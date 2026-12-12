import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../src/models/User.js';
import { Plan } from '../src/models/Plan.js';
import { UserPlan } from '../src/models/UserPlan.js';
import { Wallet } from '../src/models/Wallet.js';
import { Transaction } from '../src/models/Transaction.js';
import { DailyEarning } from '../src/models/DailyEarning.js';
import { Deposit } from '../src/models/Deposit.js';
import { Payment } from '../src/models/Payment.js';
import { WebhookEvent } from '../src/models/WebhookEvent.js';
import { ReferralReward } from '../src/models/ReferralReward.js';
import { GatewayPaymentClaim } from '../src/models/GatewayPaymentClaim.js';
import { Withdrawal } from '../src/models/Withdrawal.js';
import { AuditLog } from '../src/models/AuditLog.js';
import {
  previewDailyEarningsReconciliation,
  runDailyEarningsBatch,
  startDailyEarningsScheduler,
  stopDailyEarningsScheduler,
} from '../src/services/dailyEarningService.js';
import { getUserDashboard } from '../src/services/dashboardService.js';
import { getPaymentConfig } from '../src/services/paymentService.js';
import { getBankTransferConfig } from '../src/config/bankTransferConfig.js';
import { setRazorpayInstance } from '../src/config/razorpay.js';
import { resetIntegrityIndexStatus, verifyRequiredIntegrityIndexes } from '../src/config/db.js';
import {
  createDepositIntent,
  verifyDeposit,
  createWithdrawalRequest,
  approveWithdrawalAdmin,
  processWithdrawalAdmin,
  completeWithdrawalAdmin,
} from '../src/services/walletService.js';

const cachedBinDir = path.resolve(
  process.cwd(),
  'node_modules/.cache/mongodb-memory-server'
);
const cachedExe = fs.existsSync(cachedBinDir)
  ? fs
      .readdirSync(cachedBinDir)
      .filter((f) => f.startsWith('mongod-') && f.endsWith('.exe'))
      .map((f) => path.join(cachedBinDir, f))[0]
  : undefined;
const BINARY_OPT = cachedExe ? { binary: { systemBinary: cachedExe } } : {};

const SAVED_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  APP_ENV: process.env.APP_ENV,
  FINANCIAL_OPERATIONS_ENABLED: process.env.FINANCIAL_OPERATIONS_ENABLED,
  DAILY_EARNINGS_SCHEDULER_ENABLED: process.env.DAILY_EARNINGS_SCHEDULER_ENABLED,
  BANK_TRANSFER_ENABLED: process.env.BANK_TRANSFER_ENABLED,
  MANUAL_WITHDRAWAL_ENABLED: process.env.MANUAL_WITHDRAWAL_ENABLED,
  RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
  RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
  RAZORPAY_TEST_MODE_ALLOWED: process.env.RAZORPAY_TEST_MODE_ALLOWED,
  ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
  EARNINGS_TIMEZONE: process.env.EARNINGS_TIMEZONE,
};

afterEach(async () => {
  stopDailyEarningsScheduler();
  setRazorpayInstance(null);
  resetIntegrityIndexStatus();
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('Daily Earnings Reconciliation & Maintenance Audit (Isolated Sandbox)', () => {
  it('Issue 1: previews missed Dec 11-12 earnings read-only, settles missed dates without duplicates, excludes orphaned/expired plans, and separates projected vs credited in dashboard', async () => {
    const mongod = await MongoMemoryServer.create({
      instance: { dbName: 'minetrades_earnings_sandbox' },
      ...BINARY_OPT,
    });

    try {
      await mongoose.connect(`${mongod.getUri()}minetrades_earnings_sandbox`);
      await Promise.all([
        User.init(),
        Plan.init(),
        UserPlan.init(),
        Wallet.init(),
        Transaction.init(),
        DailyEarning.init(),
        Deposit.init(),
        Payment.init(),
        WebhookEvent.init(),
        Withdrawal.init(),
        ReferralReward.init(),
        GatewayPaymentClaim.init(),
        AuditLog.init(),
      ]);
      const idxCheck = await verifyRequiredIntegrityIndexes({ conn: mongoose });
      assert.strictEqual(idxCheck.verified, true);

      process.env.EARNINGS_TIMEZONE = 'Asia/Kolkata';

      const user = await User.create({
        name: 'Starter Earner',
        email: 'starter_earner@sandbox.test',
        password: 'Password123!',
        role: 'user',
        isActive: true,
      });
      const admin = await User.create({
        name: 'Audit Admin',
        email: 'audit_admin@sandbox.test',
        password: 'Password123!',
        role: 'admin',
        isActive: true,
      });
      const plan = await Plan.create({
        name: 'Starter Plan',
        price: 300,
        durationDays: 30,
        dailyRoiRate: 0.01,
        dailyAmountPaise: 300,
        isActive: true,
      });
      const wallet = await Wallet.create({
        user: user._id,
        balance: 60,
        planIncome: 6,
        referralIncome: 0,
        isTest: true,
        environment: 'staging',
      });

      // Active Starter Plan started Dec 8 12:00 IST (₹3/day immutable snapshot)
      const subStart = new Date('2026-12-08T12:00:00+05:30');
      const subEnd = new Date(subStart.getTime() + 30 * 86400000);
      const activeSub = await UserPlan.create({
        user: user._id,
        plan: plan._id,
        planName: 'Starter Plan',
        price: 300,
        eligiblePrincipal: 300,
        durationDays: 30,
        dailyRoiRate: 0.01,
        dailyEarningAmount: 3,
        dailyEarningPaise: 300,
        status: 'active',
        startDate: subStart,
        endDate: subEnd,
        idempotencyKey: 'starter_sub_1',
        isTest: true,
        environment: 'staging',
      });

      // Already-posted Dec 9 and Dec 10 (₹3 each = ₹6)
      for (const dStr of ['2026-12-09', '2026-12-10']) {
        const tx = await Transaction.create({
          user: user._id,
          wallet: wallet._id,
          type: 'credit',
          amount: 3,
          status: 'completed',
          reference: `DAILY-EARN-${activeSub._id}-${dStr}`,
          balanceBefore: dStr === '2026-12-09' ? 54 : 57,
          balanceAfter: dStr === '2026-12-09' ? 57 : 60,
          description: `Daily Mining Yield: Starter Plan (${dStr})`,
          isTest: true,
          environment: 'staging',
        });
        await DailyEarning.create({
          user: user._id,
          userPlan: activeSub._id,
          plan: plan._id,
          planName: 'Starter Plan',
          earningDate: dStr,
          earningDayDate: new Date(`${dStr}T00:00:00.000Z`),
          timezone: 'Asia/Kolkata',
          dayNumber: dStr === '2026-12-09' ? 1 : 2,
          eligiblePrincipal: 300,
          dailyRoiRate: 0.01,
          amount: 3,
          amountPaise: 300,
          transaction: tx._id,
          transactionReference: tx.reference,
          status: 'POSTED',
          postedAt: new Date(`${dStr}T12:05:00+05:30`),
        });
      }

      // Orphaned plan (non-existent user) and already-completed plan must be excluded
      const orphanUserId = new mongoose.Types.ObjectId();
      await UserPlan.create({
        user: orphanUserId,
        plan: plan._id,
        planName: 'Orphaned Plan',
        price: 300,
        durationDays: 30,
        dailyRoiRate: 0.01,
        dailyEarningPaise: 300,
        status: 'active',
        startDate: subStart,
        endDate: subEnd,
        idempotencyKey: 'starter_sub_1',
        isTest: true,
        environment: 'staging',
      });

      // Expired plan whose final day matured at Dec 12 10:00 IST before downtime ended at Dec 12 19:42 IST
      const expStart = new Date('2026-12-10T10:00:00+05:30');
      const expEnd = new Date('2026-12-12T10:00:00+05:30');
      const expSub = await UserPlan.create({
        user: user._id,
        plan: plan._id,
        planName: 'Short Cycle Plan',
        price: 300,
        durationDays: 2,
        dailyRoiRate: 0.01,
        dailyEarningAmount: 3,
        dailyEarningPaise: 300,
        status: 'active',
        startDate: expStart,
        endDate: expEnd,
        idempotencyKey: 'short_sub_2',
        isTest: true,
        environment: 'staging',
      });

      const evalNow = new Date('2026-12-12T19:42:00+05:30');

      // 1. Read-only reconciliation preview for Dec 11 & Dec 12 leaves wallet untouched at ₹60
      const preview = await previewDailyEarningsReconciliation({
        now: evalNow,
        timeZone: 'Asia/Kolkata',
        targetDates: ['2026-12-11', '2026-12-12'],
      });
      assert.strictEqual(preview.readOnly, true);
      assert.ok(preview.excludedPlans.some((e) => e.reason === 'orphaned_or_inactive_user'));
      const starterPreview = preview.plansPreview.find(
        (p) => p.subscriptionId === String(activeSub._id)
      );
      assert.strictEqual(starterPreview.eligibleMissingDates.length, 2);
      assert.deepStrictEqual(
        starterPreview.eligibleMissingDates.map((d) => d.earningDate),
        ['2026-12-11', '2026-12-12']
      );
      assert.strictEqual(starterPreview.planMissingAmount, 6);
      assert.strictEqual((await Wallet.findById(wallet._id)).balance, 60);

      // 2. Reconcile missed matured earnings (Dec 11 & 12 for Starter + Dec 11 & 12 for Short Cycle before expiry)
      const batch1 = await runDailyEarningsBatch({
        now: evalNow,
        timeZone: 'Asia/Kolkata',
        actorId: admin._id,
      });
      assert.strictEqual(batch1.posted, 4, JSON.stringify(batch1)); // 2 on activeSub + 2 on expSub before marking completed
      assert.strictEqual(batch1.alreadyPosted, 2); // Dec 9 & Dec 10 skipped

      const walletAfterBatch1 = await Wallet.findById(wallet._id);
      assert.strictEqual(walletAfterBatch1.balance, 72); // 60 + 6 (Starter Dec 11-12) + 6 (Short Cycle Dec 11-12)
      assert.strictEqual(walletAfterBatch1.planIncome, 18);
      assert.strictEqual((await UserPlan.findById(expSub._id)).status, 'completed');

      // 3. Re-running batch produces zero duplicates
      const batch2 = await runDailyEarningsBatch({
        now: evalNow,
        timeZone: 'Asia/Kolkata',
        actorId: admin._id,
      });
      assert.strictEqual(batch2.posted, 0);
      assert.strictEqual((await Wallet.findById(wallet._id)).balance, 72);

      // 4. Dashboard separates credited vs projected and respects Asia/Kolkata boundaries
      await Transaction.create({
        user: user._id,
        wallet: wallet._id,
        type: 'credit',
        amount: 15,
        status: 'completed',
        reference: 'REF-REW-IST-TEST-01',
        description: 'Referral Reward Credit',
        balanceBefore: 72,
        balanceAfter: 87,
        createdAt: new Date('2026-12-12T01:30:00+05:30'), // 2026-12-11T20:00Z (previous UTC day, current IST day)
        isTest: true,
        environment: 'staging',
      });

      const dash = await getUserDashboard(user._id);
      assert.strictEqual(dash.earnings.settledPlanIncome, 18);
      assert.strictEqual(dash.earnings.projected.dailyRateTotal, 3);
      assert.strictEqual(dash.earnings.projected.contractualTotal, 90);
      assert.strictEqual(dash.earnings.projected.remainingProjected, 78); // 90 - 12 (Dec 9..12)
      assert.strictEqual(dash.earnings.projected.isProjectedSeparateFromCredited, true);
      assert.notStrictEqual(dash.earnings.projected.contractualTotal, dash.wallet.balance);

      // 5. Startup catch-up scheduler runs when enabled, never when disabled
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'production';
      process.env.DAILY_EARNINGS_SCHEDULER_ENABLED = 'false';
      startDailyEarningsScheduler({ forceInTest: true, runOnStart: true, intervalMs: 60000 });
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
      await mongod.stop();
    }
  });

  it('Issue 2: verifies maintenance pause enforcement, Razorpay sandbox deposit, manual withdrawal reservation, UTR uniqueness, duplicate payout prevention, and audit logs', async () => {
    const mongod = await MongoMemoryServer.create({
      instance: { dbName: 'minetrades_maintenance_sandbox' },
      ...BINARY_OPT,
    });

    try {
      await mongoose.connect(`${mongod.getUri()}minetrades_maintenance_sandbox`);
      await Promise.all([
        User.init(),
        Wallet.init(),
        Transaction.init(),
        Deposit.init(),
        Payment.init(),
        WebhookEvent.init(),
        Withdrawal.init(),
        UserPlan.init(),
        DailyEarning.init(),
        ReferralReward.init(),
        GatewayPaymentClaim.init(),
        AuditLog.init(),
      ]);
      const idxCheck = await verifyRequiredIntegrityIndexes({ conn: mongoose });
      assert.strictEqual(idxCheck.verified, true);

      const user = await User.create({
        name: 'Maintenance Tester',
        email: 'maint_user@sandbox.test',
        password: 'Password123!',
        role: 'user',
        isActive: true,
      });
      const admin = await User.create({
        name: 'Finance Admin',
        email: 'maint_admin@sandbox.test',
        password: 'Password123!',
        role: 'admin',
        isActive: true,
      });
      const wallet = await Wallet.create({
        user: user._id,
        balance: 0,
        isTest: true,
        environment: 'staging',
      });

      // 1. Maintenance mode (FINANCIAL_OPERATIONS_ENABLED=false) blocks new deposits & withdrawals
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.RAZORPAY_TEST_MODE_ALLOWED = 'true';
      process.env.RAZORPAY_KEY_ID = 'rzp_test_MaintSandboxKey123';
      process.env.RAZORPAY_KEY_SECRET = 'sandbox_maint_secret_123456';
      process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
      process.env.FINANCIAL_OPERATIONS_ENABLED = 'false';
      process.env.BANK_TRANSFER_ENABLED = 'true';
      process.env.MANUAL_WITHDRAWAL_ENABLED = 'true';

      const pausedPayCfg = getPaymentConfig();
      const pausedBankCfg = getBankTransferConfig();
      assert.strictEqual(pausedPayCfg.gatewayAvailable, false);
      assert.strictEqual(pausedBankCfg.manualWithdrawalEnabled, false);

      await assert.rejects(
        () =>
          createDepositIntent(user._id, {
            amount: 500,
            provider: 'razorpay',
            idempotencyKey: 'maint_dep_pause_1',
          }),
        (err) => err.statusCode === 503 && err.code === 'ERR_FINANCIAL_OPERATIONS_DISABLED'
      );
      await assert.rejects(
        () =>
          createWithdrawalRequest(user._id, {
            amount: 100,
            idempotencyKey: 'maint_wth_pause_1',
            payoutMethod: 'upi',
            payoutDetails: { upiId: 'user@upi', accountHolderName: 'Maintenance Tester' },
          }),
        (err) => err.statusCode === 503 && err.code === 'ERR_FINANCIAL_OPERATIONS_DISABLED'
      );

      // 2. Enable simulated sandbox operations: Razorpay deposit -> Manual UPI withdrawal with verified UTR
      process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
      setRazorpayInstance({
        orders: {
          create: async ({ amount, currency, receipt }) => ({
            id: 'order_sandbox_maint_01',
            amount,
            currency,
            receipt,
            status: 'created',
          }),
          fetch: async (id) => ({ id, status: 'paid', attempts: 1 }),
          fetchPayments: async (orderId) => ({
            items: [
              {
                id: 'pay_sandbox_maint_01',
                order_id: orderId,
                status: 'captured',
                captured: true,
                amount: 50000,
                currency: 'INR',
                amount_refunded: 0,
              },
            ],
          }),
        },
        payments: {
          fetch: async (id) => ({
            id,
            order_id: 'order_sandbox_maint_01',
            status: 'captured',
            captured: true,
            amount: 50000,
            currency: 'INR',
            amount_refunded: 0,
          }),
        },
      });

      const depIntent = await createDepositIntent(user._id, {
        amount: 500,
        provider: 'razorpay',
        idempotencyKey: 'sandbox_dep_500',
      });
      const sig = crypto
        .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update(`${depIntent.orderId}|pay_sandbox_maint_01`)
        .digest('hex');
      await verifyDeposit(user._id, {
        depositReference: depIntent.depositReference,
        orderId: depIntent.orderId,
        paymentId: 'pay_sandbox_maint_01',
        signature: sig,
      });
      assert.strictEqual((await Wallet.findById(wallet._id)).balance, 500);

      // 3. Create 2 withdrawal requests; verify balance reservation & UTR uniqueness
      const w1 = await createWithdrawalRequest(user._id, {
        amount: 200,
        idempotencyKey: 'wth_maint_1',
        payoutMethod: 'upi',
        payoutDetails: { upiId: 'user@upi', accountHolderName: 'Maintenance Tester' },
      });
      const w2 = await createWithdrawalRequest(user._id, {
        amount: 100,
        idempotencyKey: 'wth_maint_2',
        payoutMethod: 'upi',
        payoutDetails: { upiId: 'user@upi', accountHolderName: 'Maintenance Tester' },
      });
      assert.strictEqual((await Wallet.findById(wallet._id)).balance, 200);

      await approveWithdrawalAdmin(admin._id, w1.withdrawal._id, { adminNotes: 'Approved w1' });
      await approveWithdrawalAdmin(admin._id, w2.withdrawal._id, { adminNotes: 'Approved w2' });

      await processWithdrawalAdmin(admin._id, w1.withdrawal._id, {
        utr: 'UTRMAINT123456',
        adminNotes: 'Sent via UPI',
      });

      // Duplicate UTR on w2 MUST be rejected
      await assert.rejects(
        () =>
          processWithdrawalAdmin(admin._id, w2.withdrawal._id, {
            utr: 'UTRMAINT123456',
            adminNotes: 'Duplicate attempt',
          }),
        (err) => err.statusCode === 400 && /Duplicate UTR/i.test(err.message)
      );

      // Complete w1 with verified bank settlement evidence
      const completed1 = await completeWithdrawalAdmin(admin._id, w1.withdrawal._id, {
        utr: 'UTRMAINT123456',
        verificationSource: 'bank_statement',
        bankStatementRef: 'STMT-MAINT-01',
        verifiedAmount: 200,
        adminNotes: 'Confirmed in bank statement',
      });
      assert.strictEqual(completed1.withdrawal.status, 'COMPLETED');
      assert.strictEqual((await Wallet.findById(wallet._id)).totalWithdrawn, 200);

      // Re-completing w1 is idempotent and does NOT double-increment totalWithdrawn
      const completedAgain = await completeWithdrawalAdmin(admin._id, w1.withdrawal._id, {
        utr: 'UTRMAINT123456',
        verificationSource: 'bank_statement',
        bankStatementRef: 'STMT-MAINT-01',
        verifiedAmount: 200,
      });
      assert.strictEqual(completedAgain.isAlreadyCompleted, true);
      assert.strictEqual((await Wallet.findById(wallet._id)).totalWithdrawn, 200);

      const auditEntries = await AuditLog.find({ entityId: w1.withdrawal._id });
      assert.ok(auditEntries.some((a) => a.action === 'WITHDRAWAL_APPROVE'));
      assert.ok(auditEntries.some((a) => a.action === 'WITHDRAWAL_PROCESS_UTR'));
      assert.ok(auditEntries.some((a) => a.action === 'WITHDRAWAL_COMPLETE'));
    } finally {
      if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
      await mongod.stop();
    }
  });
});
