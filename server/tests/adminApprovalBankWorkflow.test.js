import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { User } from '../src/models/User.js';
import { Wallet } from '../src/models/Wallet.js';
import { Deposit } from '../src/models/Deposit.js';
import { Withdrawal } from '../src/models/Withdrawal.js';
import { Transaction } from '../src/models/Transaction.js';
import { AuditLog } from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/tokenService.js';
import { getBankTransferConfig } from '../src/config/bankTransferConfig.js';

describe('Admin Approval, Bank Deposit & Manual Withdrawal Workflow Integration Tests', () => {
  let server;
  let baseUrl;

  const userId = new mongoose.Types.ObjectId();
  const otherUserId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();

  let userToken;
  let otherUserToken;
  let adminToken;

  // In-memory collections
  let users = new Map();
  let wallets = new Map();
  let deposits = new Map();
  let withdrawals = new Map();
  let transactions = [];
  let auditLogs = [];

  // Mongoose original methods
  let origUserFindById;
  let origUserFind;
  let origWalletFindOne;
  let origWalletFindOneAndUpdate;
  let origWalletFind;
  let origDepositCreate;
  let origDepositFind;
  let origDepositFindById;
  let origDepositFindOne;
  let origDepositFindOneAndUpdate;
  let origDepositUpdateOne;
  let origWithdrawalCreate;
  let origWithdrawalFind;
  let origWithdrawalFindById;
  let origWithdrawalFindOne;
  let origWithdrawalFindOneAndUpdate;
  let origTransactionCreate;
  let origTransactionFind;
  let origTransactionFindOne;
  let origTransactionFindOneAndUpdate;
  let origAuditLogCreate;
  let origEnvSnapshot;

  before(async () => {
    origEnvSnapshot = {
      NODE_ENV: process.env.NODE_ENV,
      BANK_TRANSFER_ENABLED: process.env.BANK_TRANSFER_ENABLED,
      BANK_DEPOSIT_ENABLED: process.env.BANK_DEPOSIT_ENABLED,
      MANUAL_WITHDRAWAL_ENABLED: process.env.MANUAL_WITHDRAWAL_ENABLED,
      BANK_TRANSFER_TEST_MODE: process.env.BANK_TRANSFER_TEST_MODE,
      BUSINESS_ACCOUNT_NAME: process.env.BUSINESS_ACCOUNT_NAME,
      BUSINESS_BANK_NAME: process.env.BUSINESS_BANK_NAME,
      BUSINESS_ACCOUNT_NUMBER: process.env.BUSINESS_ACCOUNT_NUMBER,
      BUSINESS_ACCOUNT_IFSC: process.env.BUSINESS_ACCOUNT_IFSC,
      BUSINESS_UPI_ID: process.env.BUSINESS_UPI_ID,
    };

    process.env.NODE_ENV = 'test';
    process.env.BUSINESS_ACCOUNT_NAME = 'Test Sandbox Bank Holding';
    process.env.BUSINESS_BANK_NAME = 'Sandbox Test Bank';
    process.env.BUSINESS_ACCOUNT_NUMBER = 'TEST000011223344';
    process.env.BUSINESS_ACCOUNT_IFSC = 'SBOX0001234';
    process.env.BUSINESS_UPI_ID = 'sandboxtest@okbank';

    // Generate auth tokens
    userToken = generateAccessToken({ id: userId, role: 'user' });
    otherUserToken = generateAccessToken({ id: otherUserId, role: 'user' });
    adminToken = generateAccessToken({ id: adminId, role: 'admin' });

    // Store original Mongoose stubs
    origUserFindById = User.findById;
    origUserFind = User.find;
    origWalletFindOne = Wallet.findOne;
    origWalletFindOneAndUpdate = Wallet.findOneAndUpdate;
    origWalletFind = Wallet.find;
    origDepositCreate = Deposit.create;
    origDepositFind = Deposit.find;
    origDepositFindById = Deposit.findById;
    origDepositFindOne = Deposit.findOne;
    origDepositFindOneAndUpdate = Deposit.findOneAndUpdate;
    origDepositUpdateOne = Deposit.updateOne;
    origWithdrawalCreate = Withdrawal.create;
    origWithdrawalFind = Withdrawal.find;
    origWithdrawalFindById = Withdrawal.findById;
    origWithdrawalFindOne = Withdrawal.findOne;
    origWithdrawalFindOneAndUpdate = Withdrawal.findOneAndUpdate;
    origTransactionCreate = Transaction.create;
    origTransactionFind = Transaction.find;
    origTransactionFindOne = Transaction.findOne;
    origTransactionFindOneAndUpdate = Transaction.findOneAndUpdate;
    origAuditLogCreate = AuditLog.create;

    // Start HTTP test server
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const address = server.address();
        baseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    // Restore all Mongoose stubs
    User.findById = origUserFindById;
    User.find = origUserFind;
    Wallet.findOne = origWalletFindOne;
    Wallet.findOneAndUpdate = origWalletFindOneAndUpdate;
    Wallet.find = origWalletFind;
    Deposit.create = origDepositCreate;
    Deposit.find = origDepositFind;
    Deposit.findById = origDepositFindById;
    Deposit.findOne = origDepositFindOne;
    Deposit.findOneAndUpdate = origDepositFindOneAndUpdate;
    Deposit.updateOne = origDepositUpdateOne;
    Withdrawal.create = origWithdrawalCreate;
    Withdrawal.find = origWithdrawalFind;
    Withdrawal.findById = origWithdrawalFindById;
    Withdrawal.findOne = origWithdrawalFindOne;
    Withdrawal.findOneAndUpdate = origWithdrawalFindOneAndUpdate;
    Transaction.create = origTransactionCreate;
    Transaction.find = origTransactionFind;
    Transaction.findOne = origTransactionFindOne;
    Transaction.findOneAndUpdate = origTransactionFindOneAndUpdate;
    AuditLog.create = origAuditLogCreate;

    if (origEnvSnapshot) {
      for (const [key, val] of Object.entries(origEnvSnapshot)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }

    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    // Reset test state before each test
    users.clear();
    wallets.clear();
    deposits.clear();
    withdrawals.clear();
    transactions = [];
    auditLogs = [];

    // Seed test users
    users.set(String(userId), {
      _id: userId,
      name: 'Nikhil Miner',
      email: 'nikhil@minetrades.test',
      role: 'user',
      isActive: true,
    });

    users.set(String(otherUserId), {
      _id: otherUserId,
      name: 'Bob Miner',
      email: 'bob@minetrades.test',
      role: 'user',
      isActive: true,
    });

    users.set(String(adminId), {
      _id: adminId,
      name: 'Chief Admin',
      email: 'admin@minetrades.test',
      role: 'admin',
      isActive: true,
    });

    // Seed initial user wallet with 1,000 INR
    wallets.set(String(userId), {
      _id: new mongoose.Types.ObjectId(),
      user: userId,
      balance: 1000,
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

    // Wire up in-memory Mongoose stubs
    User.findById = (id) => ({
      select: () => Promise.resolve(users.get(String(id)) || null),
    });

    User.find = () => ({
      select: () => Promise.resolve([...users.values()]),
    });

    Wallet.findOne = (query) => {
      const uId = String(query.user);
      const w = wallets.get(uId);
      return Promise.resolve(w ? { ...w } : null);
    };

    Wallet.find = (query = {}) => {
      let list = [...wallets.values()];
      if (query.user?.$in) {
        const allowed = query.user.$in.map(String);
        list = list.filter((w) => allowed.includes(String(w.user)));
      }
      return Promise.resolve(list);
    };

    Wallet.findOneAndUpdate = async (query, update) => {
      const uId = String(query.user);
      const w = wallets.get(uId);
      if (!w) return null;

      // Condition: balance gte
      if (query.balance?.$gte !== undefined && w.balance < query.balance.$gte) {
        return null;
      }

      // Condition: processedOperations ne
      if (query.processedOperations?.$ne) {
        if (w.processedOperations.includes(query.processedOperations.$ne)) {
          return null;
        }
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
      const id = new mongoose.Types.ObjectId();
      const created = {
        _id: id,
        ...doc,
        createdAt: new Date(),
        updatedAt: new Date(),
        save: async function () {
          deposits.set(String(this._id), this);
          return this;
        },
      };
      deposits.set(String(id), created);
      return created;
    };

    Deposit.findOne = (query) => {
      let match = null;
      for (const d of deposits.values()) {
        if (query.utr && d.utr === query.utr) {
          match = d;
          break;
        }
        if (query.depositReference && d.depositReference === query.depositReference) {
          match = d;
          break;
        }
        if (query.idempotencyKey && String(d.user) === String(query.user) && d.idempotencyKey === query.idempotencyKey) {
          match = d;
          break;
        }
      }
      return Promise.resolve(match ? { ...match } : null);
    };

    Deposit.findById = (id) => {
      const d = deposits.get(String(id));
      if (!d) return Promise.resolve(null);
      return Promise.resolve({
        ...d,
        save: async function () {
          deposits.set(String(this._id), this);
          return this;
        },
      });
    };

    Deposit.findOneAndUpdate = async (query, update) => {
      const d = deposits.get(String(query._id));
      if (!d) return null;

      if (query.status?.$in && !query.status.$in.includes(d.status)) {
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

    Withdrawal.create = async (doc) => {
      const item = Array.isArray(doc) ? doc[0] : doc;
      const id = new mongoose.Types.ObjectId();
      const created = {
        _id: id,
        ...item,
        createdAt: new Date(),
        updatedAt: new Date(),
        save: async function () {
          withdrawals.set(String(this._id), this);
          return this;
        },
      };
      withdrawals.set(String(id), created);
      return Array.isArray(doc) ? [created] : created;
    };

    Withdrawal.findOne = (query) => {
      for (const w of withdrawals.values()) {
        if (query.user && String(w.user) === String(query.user)) {
          if (query.idempotencyKey && w.idempotencyKey === query.idempotencyKey) {
            return Promise.resolve({ ...w });
          }
        }
        if (query.utr && w.utr === query.utr) {
          if (!query._id?.$ne || String(w._id) !== String(query._id.$ne)) {
            return Promise.resolve({ ...w });
          }
        }
      }
      return Promise.resolve(null);
    };

    Withdrawal.findById = (id) => {
      const w = withdrawals.get(String(id));
      if (!w) return Promise.resolve(null);
      return Promise.resolve({
        ...w,
        save: async function () {
          withdrawals.set(String(this._id), this);
          return this;
        },
      });
    };

    Withdrawal.findOneAndUpdate = async (query, update) => {
      const w = withdrawals.get(String(query._id));
      if (!w) return null;

      if (query.status?.$in && !query.status.$in.includes(w.status)) {
        return null;
      }
      if (query.status && typeof query.status === 'string' && w.status !== query.status) {
        return null;
      }
      if (query.refundIssued !== undefined && w.refundIssued !== query.refundIssued) {
        return null;
      }

      if (update.$set) Object.assign(w, update.$set);
      if (update.$push?.statusHistory) {
        if (!Array.isArray(w.statusHistory)) w.statusHistory = [];
        w.statusHistory.push(update.$push.statusHistory);
      }
      withdrawals.set(String(w._id), w);
      return { ...w };
    };

    Transaction.create = async (data) => {
      const items = Array.isArray(data) ? data : [data];
      const created = items.map((item) => ({
        _id: new mongoose.Types.ObjectId(),
        ...item,
        createdAt: new Date(),
      }));
      transactions.push(...created);
      return Array.isArray(data) ? created : created[0];
    };

    Transaction.findOne = (query) => {
      const match = transactions.find((t) => t.reference === query.reference);
      return Promise.resolve(match ? { ...match } : null);
    };

    Transaction.findOneAndUpdate = async (query, update) => {
      const match = transactions.find((t) => t.reference === query.reference);
      if (match && update.$set) {
        Object.assign(match, update.$set);
      }
      return match ? { ...match } : null;
    };

    AuditLog.create = async (doc) => {
      const items = Array.isArray(doc) ? doc : [doc];
      auditLogs.push(...items);
      return items;
    };
  });

  describe('1. Bank Transfer Config & Feature Flag Governance', () => {
    it('returns business bank details when deposit feature is active in test mode', async () => {
      const res = await fetch(`${baseUrl}/api/v1/wallet/bank-transfer/config`, {
        headers: { Authorization: `Bearer ${userToken}` },
      });
      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.strictEqual(data.success, true);
      assert.ok(data.config);
      assert.strictEqual(data.config.isTestMode, true);
      assert.ok(data.config.businessBankDetails);
      assert.ok(data.config.businessBankDetails.accountNumber);
      assert.ok(data.config.businessBankDetails.ifscCode);
    });

    it('rejects unauthenticated request to bank-transfer config with 401', async () => {
      const res = await fetch(`${baseUrl}/api/v1/wallet/bank-transfer/config`);
      assert.strictEqual(res.status, 401);
    });
  });

  describe('2. Bank Transfer Deposit Submission Workflow', () => {
    it('successfully submits manual bank deposit with UTR and sets status PENDING_VERIFICATION without crediting wallet', async () => {
      const walletBefore = wallets.get(String(userId)).balance;

      const res = await fetch(`${baseUrl}/api/v1/wallet/deposit/bank-transfer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          amount: 500,
          utr: 'UTR987654321012',
          paymentDate: new Date().toISOString(),
          payerName: 'Nikhil Payer',
          receiptNotes: 'Transferred from HDFC Netbanking',
        }),
      });

      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.success, true);
      assert.strictEqual(data.deposit.status, 'PENDING_VERIFICATION');
      assert.strictEqual(data.deposit.amount, 500);
      assert.strictEqual(data.deposit.utr, 'UTR987654321012');
      assert.strictEqual(data.deposit.payerName, 'Nikhil Payer');

      // CRITICAL INTEGRITY CHECK: Wallet balance must NOT be credited upon submission
      const walletAfter = wallets.get(String(userId)).balance;
      assert.strictEqual(walletAfter, walletBefore, 'Wallet balance must NOT change upon deposit submission');
    });

    it('rejects duplicate UTR submission with 400 Bad Request', async () => {
      // First submission
      await fetch(`${baseUrl}/api/v1/wallet/deposit/bank-transfer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          amount: 500,
          utr: 'UTR_DUPLICATE_TEST_01',
          paymentDate: new Date().toISOString(),
          payerName: 'Nikhil Payer',
        }),
      });

      // Second submission with exact same UTR
      const res = await fetch(`${baseUrl}/api/v1/wallet/deposit/bank-transfer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          amount: 1000,
          utr: 'UTR_DUPLICATE_TEST_01',
          paymentDate: new Date().toISOString(),
          payerName: 'Another Payer',
        }),
      });

      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert.strictEqual(data.success, false);
      assert.match(data.message, /Duplicate UTR/i);
    });

    it('rejects bank deposit with missing or malformed UTR', async () => {
      const res = await fetch(`${baseUrl}/api/v1/wallet/deposit/bank-transfer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          amount: 500,
          utr: '123', // Too short (min 6 chars)
          paymentDate: new Date().toISOString(),
          payerName: 'Nikhil Payer',
        }),
      });

      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert.strictEqual(data.success, false);
      assert.match(data.message, /UTR/i);
    });

    it('rejects future payment dates with 400', async () => {
      const futureDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const res = await fetch(`${baseUrl}/api/v1/wallet/deposit/bank-transfer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          amount: 500,
          utr: 'UTR_FUTURE_DATE_01',
          paymentDate: futureDate,
          payerName: 'Nikhil Payer',
        }),
      });

      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert.match(data.message, /future/i);
    });
  });

  describe('3. Admin Deposit Approval & Exactly-Once Ledger Credit', () => {
    it('rejects non-admin from approving or rejecting deposits (403 Forbidden)', async () => {
      // Create a pending deposit
      const dep = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 500,
        currency: 'INR',
        depositReference: 'DEP-SEC-01',
        provider: 'bank_transfer',
        status: 'PENDING_VERIFICATION',
        utr: 'UTR_SEC_TEST_01',
      });

      const resApprove = await fetch(`${baseUrl}/api/v1/wallet/admin/deposits/${dep._id}/approve`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`, // Regular user token
        },
      });
      assert.strictEqual(resApprove.status, 403);

      const resReject = await fetch(`${baseUrl}/api/v1/wallet/admin/deposits/${dep._id}/reject`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`, // Regular user token
        },
        body: JSON.stringify({ reason: 'Unauthorized attempt' }),
      });
      assert.strictEqual(resReject.status, 403);
    });

    it('allows authorized administrator to approve deposit, crediting wallet atomically and creating Transaction ledger', async () => {
      const balanceBefore = wallets.get(String(userId)).balance; // 1,000

      // Seed a pending deposit
      const dep = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 750,
        currency: 'INR',
        depositReference: 'DEP-APPRV-01',
        provider: 'bank_transfer',
        status: 'PENDING_VERIFICATION',
        utr: 'UTR_APPRV_TEST_01',
        payerName: 'Nikhil Verified',
      });

      const res = await fetch(`${baseUrl}/api/v1/wallet/admin/deposits/${dep._id}/approve`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          adminNotes: 'HDFC Statement Verified Credit Ref #91823',
          verificationSource: 'HDFC Bank Corporate NetBanking',
        }),
      });

      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.strictEqual(data.success, true);
      assert.strictEqual(data.deposit.status, 'COMPLETED');

      // Verify wallet balance incremented exactly once
      const balanceAfter = wallets.get(String(userId)).balance;
      assert.strictEqual(balanceAfter, balanceBefore + 750, 'Wallet balance must be credited exactly +750');

      // Verify Transaction ledger created
      const tx = transactions.find((t) => t.reference === dep.depositReference);
      assert.ok(tx, 'Transaction ledger must exist for approved deposit');
      assert.strictEqual(tx.type, 'credit');
      assert.strictEqual(tx.amount, 750);
      assert.strictEqual(tx.status, 'completed');

      // Verify AuditLog written
      const audit = auditLogs.find((a) => a.operationReference === dep.depositReference);
      assert.ok(audit, 'AuditLog entry must be recorded');
      assert.strictEqual(audit.action, 'DEPOSIT_APPROVE_CREDIT');
    });

    it('ensures second approval attempt on already completed deposit is idempotent without double-credit', async () => {
      const dep = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 300,
        currency: 'INR',
        depositReference: 'DEP-IDEMP-01',
        provider: 'bank_transfer',
        status: 'PENDING_VERIFICATION',
        utr: 'UTR_IDEMP_TEST_01',
      });

      // First approval with required bank statement evidence
      await fetch(`${baseUrl}/api/v1/wallet/admin/deposits/${dep._id}/approve`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          verificationSource: 'HDFC Corporate Statement Ref #IDEMP-01',
        }),
      });

      const balanceAfterFirst = wallets.get(String(userId)).balance;

      // Second approval attempt
      const resSecond = await fetch(`${baseUrl}/api/v1/wallet/admin/deposits/${dep._id}/approve`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          verificationSource: 'HDFC Corporate Statement Ref #IDEMP-01',
        }),
      });

      assert.strictEqual(resSecond.status, 200);
      const secondData = await resSecond.json();
      assert.strictEqual(secondData.isAlreadyVerified, true);

      // Verify balance did NOT double-credit
      const balanceAfterSecond = wallets.get(String(userId)).balance;
      assert.strictEqual(balanceAfterSecond, balanceAfterFirst, 'Balance must not change on duplicate approval');
    });

    it('rejecting a deposit marks status REJECTED and NEVER credits the wallet', async () => {
      const balanceBefore = wallets.get(String(userId)).balance;

      const dep = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 1500,
        currency: 'INR',
        depositReference: 'DEP-REJ-01',
        provider: 'bank_transfer',
        status: 'PENDING_VERIFICATION',
        utr: 'UTR_REJ_TEST_01',
      });

      const res = await fetch(`${baseUrl}/api/v1/wallet/admin/deposits/${dep._id}/reject`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          reason: 'UTR not found in business bank account statement after 48 hours',
        }),
      });

      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.strictEqual(data.success, true);
      assert.strictEqual(data.deposit.status, 'REJECTED');

      // CRITICAL INTEGRITY CHECK: Wallet balance must NOT be credited upon rejection
      const balanceAfter = wallets.get(String(userId)).balance;
      assert.strictEqual(balanceAfter, balanceBefore, 'Wallet balance must remain unchanged on rejection');

      // Verify no credit Transaction ledger entry was created
      const tx = transactions.find((t) => t.reference === dep.depositReference);
      assert.strictEqual(tx, undefined, 'No credit transaction ledger entry may be created for rejected deposit');
    });

    it('successfully rejects deposit when rejectionReason field is passed from admin dashboard', async () => {
      // Seed a deposit in 'created' status (mirroring target 6b0c5b40d6a717b113642640)
      const dep = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 100,
        currency: 'INR',
        depositReference: 'DEP-REJ-REASON-TEST',
        provider: 'razorpay',
        status: 'created',
      });

      const res = await fetch(`${baseUrl}/api/v1/wallet/admin/deposits/${dep._id}/reject`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          rejectionReason: 'Invalid deposit callback or payment expired',
          adminNotes: 'Admin rejected created deposit',
        }),
      });

      assert.strictEqual(res.status, 200, 'Must return 200 OK for rejectionReason payload');
      const data = await res.json();
      assert.strictEqual(data.success, true);
      assert.strictEqual(data.deposit.status, 'REJECTED');
      assert.strictEqual(data.deposit.rejectionReason, 'Invalid deposit callback or payment expired');
    });
  });

  describe('4. Withdrawal Manual Bank Transfer Lifecycle & Verification Checks', () => {
    it('creates withdrawal request, sets status PENDING, and reserves wallet balance atomically', async () => {
      const balanceBefore = wallets.get(String(userId)).balance; // e.g. 1,000+

      const res = await fetch(`${baseUrl}/api/v1/wallet/withdraw`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          amount: 250,
          payoutMethod: 'bank_transfer',
          idempotencyKey: 'wth_test_idemp_101',
          payoutDetails: {
            accountHolderName: 'Nikhil Waghade',
            bankName: 'State Bank of India',
            accountNumber: '123456789012',
            confirmAccountNumber: '123456789012',
            ifscCode: 'SBIN0001234',
          },
        }),
      });

      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.success, true);
      assert.ok(data.withdrawal);
      assert.strictEqual(data.withdrawal.status, 'PENDING');
      assert.strictEqual(data.withdrawal.amount, 250);

      // Verify balance was reserved
      const balanceAfter = wallets.get(String(userId)).balance;
      assert.strictEqual(balanceAfter, balanceBefore - 250, 'Wallet balance must be reserved (-250)');

      // Verify masked identifier
      assert.match(data.withdrawal.payoutDetails.maskedIdentifier, /\*\*\*\*\*\*9012/);
    });

    it('rejects withdrawal exceeding available balance with 400', async () => {
      const res = await fetch(`${baseUrl}/api/v1/wallet/withdraw`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          amount: 50000, // Exceeds balance but within max per request limit
          payoutMethod: 'upi',
          idempotencyKey: 'wth_excess_102',
          payoutDetails: {
            upiId: 'test@okaxis',
          },
        }),
      });

      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert.match(data.message, /Insufficient/i);
    });

    it('admin approval alone marks status APPROVED but does NOT mark withdrawal completed', async () => {
      // Seed a pending withdrawal
      const wth = await Withdrawal.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 200,
        currency: 'INR',
        withdrawalReference: 'WTH-APPRV-TEST',
        status: 'PENDING',
        payoutMethod: 'bank_transfer',
        payoutDetails: { maskedIdentifier: '******1234' },
      });

      const res = await fetch(`${baseUrl}/api/v1/wallet/admin/withdrawals/${wth._id}/approve`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ adminNotes: 'Approved for payout queue' }),
      });

      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.strictEqual(data.withdrawal.status, 'APPROVED');
      assert.notStrictEqual(data.withdrawal.status, 'COMPLETED', 'Admin approval alone must NOT mark completed');
    });

    it('admin entering UTR transitions status to PROCESSING but does NOT mark withdrawal completed', async () => {
      // Seed an approved withdrawal
      const wth = await Withdrawal.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 200,
        currency: 'INR',
        withdrawalReference: 'WTH-PROC-TEST',
        status: 'APPROVED',
        payoutMethod: 'bank_transfer',
        payoutDetails: { maskedIdentifier: '******1234' },
      });

      const res = await fetch(`${baseUrl}/api/v1/wallet/admin/withdrawals/${wth._id}/process`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          utr: 'UTR_BANK_TRANSFER_777',
          adminNotes: 'IMPS Payout initiated via Corporate NetBanking',
        }),
      });

      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.strictEqual(data.withdrawal.status, 'PROCESSING');
      assert.strictEqual(data.withdrawal.utr, 'UTR_BANK_TRANSFER_777');
      assert.notStrictEqual(data.withdrawal.status, 'COMPLETED', 'Entering a UTR alone must NOT mark completed');
    });

    it('requires independent verification source to mark withdrawal COMPLETED and updates totalWithdrawn', async () => {
      // Seed a processing withdrawal with UTR
      const wth = await Withdrawal.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 350,
        currency: 'INR',
        withdrawalReference: 'WTH-CMPLT-TEST',
        status: 'PROCESSING',
        utr: 'UTR_BANK_STATEMENT_999',
        payoutMethod: 'bank_transfer',
        payoutDetails: { maskedIdentifier: '******1234' },
      });

      // Attempt complete without verification source -> 400
      const resFail = await fetch(`${baseUrl}/api/v1/wallet/admin/withdrawals/${wth._id}/complete`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({}),
      });
      assert.strictEqual(resFail.status, 400);

      // Complete with valid verification source
      const resSuccess = await fetch(`${baseUrl}/api/v1/wallet/admin/withdrawals/${wth._id}/complete`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          verificationSource: 'HDFC Corporate Statement 26-Nov #9482',
          adminNotes: 'Funds confirmed debited and beneficiary settled',
        }),
      });

      assert.strictEqual(resSuccess.status, 200);
      const data = await resSuccess.json();
      assert.strictEqual(data.withdrawal.status, 'COMPLETED');
      assert.strictEqual(data.withdrawal.payoutVerificationSource, 'HDFC Corporate Statement 26-Nov #9482');

      // Verify wallet totalWithdrawn incremented
      const w = wallets.get(String(userId));
      assert.strictEqual(w.totalWithdrawn >= 350, true);
    });

    it('rejecting withdrawal releases reserved balance back to user wallet exactly once', async () => {
      const balanceBefore = wallets.get(String(userId)).balance;

      // Seed a pending withdrawal of 400
      const wth = await Withdrawal.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 400,
        currency: 'INR',
        withdrawalReference: 'WTH-REFUND-TEST',
        status: 'PENDING',
        payoutMethod: 'bank_transfer',
        refundIssued: false,
      });

      // Admin rejects
      const resReject = await fetch(`${baseUrl}/api/v1/wallet/admin/withdrawals/${wth._id}/reject`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          reason: 'Beneficiary account invalid or frozen by bank',
        }),
      });

      assert.strictEqual(resReject.status, 200);
      const data = await resReject.json();
      assert.strictEqual(data.withdrawal.status, 'REJECTED');

      // Verify balance released (+400)
      const balanceAfter = wallets.get(String(userId)).balance;
      assert.strictEqual(balanceAfter, balanceBefore + 400, 'Reserved balance must be restored to wallet');

      // Verify second rejection attempt fails or does not double refund
      const resRejectSecond = await fetch(`${baseUrl}/api/v1/wallet/admin/withdrawals/${wth._id}/reject`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ reason: 'Duplicate rejection attempt' }),
      });
      assert.strictEqual(resRejectSecond.status, 400);

      // Verify balance did not change
      const balanceFinal = wallets.get(String(userId)).balance;
      assert.strictEqual(balanceFinal, balanceAfter, 'Balance must not double refund');
    });

    it('enforces status update is strictly admin-only (rejects 401 unauthenticated and 403 regular user)', async () => {
      const wth = await Withdrawal.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 100,
        currency: 'INR',
        withdrawalReference: 'WTH-AUTH-TEST',
        status: 'COMPLETED',
        payoutMethod: 'upi',
      });

      // 1. Unauthenticated request -> 401
      const resUnauth = await fetch(`${baseUrl}/api/v1/wallet/admin/withdrawals/${wth._id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'COMPLETED', adminNotes: 'Unauthenticated attempt' }),
      });
      assert.strictEqual(resUnauth.status, 401);

      // 2. Regular user (role: 'user') -> 403 Forbidden
      const resForbidden = await fetch(`${baseUrl}/api/v1/wallet/admin/withdrawals/${wth._id}/status`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({ status: 'COMPLETED', adminNotes: 'User attempt' }),
      });
      assert.strictEqual(resForbidden.status, 403);
    });

    it('allows admin to update notes or confirm status on already COMPLETED withdrawal without 400 error', async () => {
      const totalWithdrawnBefore = wallets.get(String(userId)).totalWithdrawn || 0;

      // Seed a completed withdrawal (mirroring target 6b0d5b504c8f1e4e38c5713e)
      const wth = await Withdrawal.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 100,
        currency: 'INR',
        withdrawalReference: 'WTH-1796037456048-A0F58B',
        status: 'COMPLETED',
        utr: '414442444554',
        payoutVerificationSource: 'T2611301640450229765300',
        payoutMethod: 'upi',
        refundIssued: false,
      });

      // Admin updates notes with same status COMPLETED
      const res = await fetch(`${baseUrl}/api/v1/wallet/admin/withdrawals/${wth._id}/status`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          status: 'COMPLETED',
          adminNotes: 'Confirmed external bank settlement with UTR 414442444554',
        }),
      });

      assert.strictEqual(res.status, 200, 'Must return 200 OK instead of 400 Bad Request');
      const data = await res.json();
      assert.strictEqual(data.success, true);
      assert.strictEqual(data.withdrawal.status, 'COMPLETED');
      assert.strictEqual(data.withdrawal.adminNotes, 'Confirmed external bank settlement with UTR 414442444554');

      // Verify totalWithdrawn was NOT double counted
      const totalWithdrawnAfter = wallets.get(String(userId)).totalWithdrawn || 0;
      assert.strictEqual(totalWithdrawnAfter, totalWithdrawnBefore, 'totalWithdrawn must NOT be double-incremented');

      // Admin places completed withdrawal ON_HOLD for audit
      const resHold = await fetch(`${baseUrl}/api/v1/wallet/admin/withdrawals/${wth._id}/status`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          status: 'ON_HOLD',
          adminNotes: 'Temporary audit hold',
        }),
      });
      assert.strictEqual(resHold.status, 200);
      const holdData = await resHold.json();
      assert.strictEqual(holdData.withdrawal.status, 'ON_HOLD');
    });
  });
});
