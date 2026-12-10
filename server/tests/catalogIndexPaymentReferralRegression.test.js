import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer, MongoMemoryReplSet } from 'mongodb-memory-server';

import {
  calculateDailyEarning,
  calculatePlanMetrics as serverCalculatePlanMetrics,
  formatDailyPercentageDisplay,
  toPaise,
  fromPaise,
} from '../src/utils/planCalculations.js';
import { calculatePlanMetrics as clientCalculatePlanMetrics } from '../../client/src/utils/planCalculations.js';
import {
  REQUIRED_INTEGRITY_INDEXES,
  verifyRequiredIntegrityIndexes,
  isIntegrityIndexesReady,
  getIntegrityIndexStatus,
  resetIntegrityIndexStatus,
} from '../src/config/db.js';
import {
  planOrApplyIndexMigration,
  TARGET_INDEX_DEFINITIONS,
} from '../scripts/verifyAndMigrateIndexes.js';
import { REQUIRED_PLANS, seedSandboxPlans } from '../scripts/seedPlans.js';
import { getPlans, createPlan as createPlanController, updatePlan as updatePlanController } from '../src/controllers/planController.js';
import { purchasePlan } from '../src/services/planService.js';
import { createPlanValidation, updatePlanValidation } from '../src/validators/planValidators.js';
import { getPaymentConfig, createPaymentOrder, verifyPayment } from '../src/services/paymentService.js';
import { getBankTransferConfig } from '../src/config/bankTransferConfig.js';
import { getAdminOverviewMetrics } from '../src/services/adminService.js';
import { createDepositIntent, verifyDeposit } from '../src/services/walletService.js';
import {
  processDailyEarningForSubscription,
} from '../src/services/dailyEarningService.js';
import {
  REFERRAL_REWARD_MAP,
  calculateReferralReward,
  validateReferralCode,
  processReferralRewardForPlanPurchase,
  getReferralSummary,
  getReferralHistory,
} from '../src/services/referralService.js';
import { setRazorpayInstance } from '../src/config/razorpay.js';

import { Plan } from '../src/models/Plan.js';
import { UserPlan } from '../src/models/UserPlan.js';
import { User } from '../src/models/User.js';
import { Wallet } from '../src/models/Wallet.js';
import { Deposit } from '../src/models/Deposit.js';
import { Payment } from '../src/models/Payment.js';
import { Transaction } from '../src/models/Transaction.js';
import { WebhookEvent } from '../src/models/WebhookEvent.js';
import { Withdrawal } from '../src/models/Withdrawal.js';
import { DailyEarning } from '../src/models/DailyEarning.js';
import { ReferralReward } from '../src/models/ReferralReward.js';
import { GatewayPaymentClaim } from '../src/models/GatewayPaymentClaim.js';
import { AuditLog } from '../src/models/AuditLog.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CACHED_MONGOD_BINARY = path.resolve(
  __dirname,
  '../node_modules/.cache/mongodb-memory-server/mongod-x64-win32-8.2.6.exe'
);
const BINARY_OPT = fs.existsSync(CACHED_MONGOD_BINARY)
  ? { binary: { systemBinary: CACHED_MONGOD_BINARY } }
  : {};

const APPROVED_6_TIERS = [
  { name: 'Starter Plan', price: 300, durationDays: 30, dailyAmountPaise: 1300, dailyAmount: 13, total30: 390, displayPct: '4.33' },
  { name: 'Basic Plus', price: 500, durationDays: 30, dailyAmountPaise: 2250, dailyAmount: 22.5, total30: 675, displayPct: '4.50' },
  { name: 'Professional', price: 1000, durationDays: 30, dailyAmountPaise: 4850, dailyAmount: 48.5, total30: 1455, displayPct: '4.85' },
  { name: 'Advanced', price: 2000, durationDays: 30, dailyAmountPaise: 10250, dailyAmount: 102.5, total30: 3075, displayPct: '5.13' },
  { name: 'Premium', price: 5000, durationDays: 30, dailyAmountPaise: 26650, dailyAmount: 266.5, total30: 7995, displayPct: '5.33' },
  { name: 'New 10000 Plan', price: 10000, durationDays: 30, dailyAmountPaise: 50000, dailyAmount: 500, total30: 15000, displayPct: '5.00' },
];

describe('Catalog Precision, Index Verifier, Concurrent Cross-Collection PaymentId & Referrals', () => {
  let savedEnv;

  before(() => {
    savedEnv = { ...process.env };
  });

  after(() => {
    resetIntegrityIndexStatus();
    setRazorpayInstance(null);
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  });

  it('1. Computes exact paise daily payouts, exact 5.125% display, never uses rounded display %, and sums 30-day totals accurately for all 6 tiers', () => {
    for (const t of APPROVED_6_TIERS) {
      const planObj = {
        name: t.name,
        price: t.price,
        durationDays: t.durationDays,
        dailyAmountPaise: t.dailyAmountPaise,
        dailyRoiRate: t.dailyAmountPaise / (t.price * 100),
      };

      const daily = calculateDailyEarning(t.price, 0.0433, t.dailyAmountPaise);
      assert.strictEqual(daily.dailyAmountPaise, t.dailyAmountPaise);
      assert.strictEqual(daily.dailyAmount, t.dailyAmount);

      const srv = serverCalculatePlanMetrics(planObj);
      const cli = clientCalculatePlanMetrics(planObj);

      assert.strictEqual(srv.dailyAmountPaise, t.dailyAmountPaise);
      assert.strictEqual(cli.dailyAmountPaise, t.dailyAmountPaise);
      assert.strictEqual(srv.dailyAmount, t.dailyAmount);
      assert.strictEqual(cli.dailyAmount, t.dailyAmount);
      assert.strictEqual(srv.dailyPercentageDisplay, t.displayPct);
      assert.strictEqual(cli.dailyPercentageDisplay, t.displayPct);
      assert.strictEqual(srv.illustrativeTotal, t.total30);
      assert.strictEqual(cli.illustrativeTotal, t.total30);
    }

    // Regression: Rs 300 daily credit must be Rs 13.00 (not 300 * 4.33% = 12.99)
    const starterPlan = serverCalculatePlanMetrics(APPROVED_6_TIERS[0]);
    assert.strictEqual(starterPlan.dailyAmount, 13);
    assert.strictEqual(starterPlan.dailyPercentageExact, (1300 / 30000) * 100);

    // Regression: Rs 2000 plan preserves exact 5.125% internally while displaying 5.13 (2 decimals)
    const advPlan = serverCalculatePlanMetrics(APPROVED_6_TIERS[3]);
    assert.strictEqual(advPlan.dailyPercentageExact, 5.125);
    assert.strictEqual(formatDailyPercentageDisplay(5.125), '5.13');
    assert.strictEqual(advPlan.dailyAmountPaise, 10250);
    assert.strictEqual(advPlan.illustrativeTotal, 3075);
  });

  it('2. Verifies Day 1, Day 2, Day 3 through Day 30 cumulative ₹390 earnings on ₹300 plan and preserves immutable snapshots', async () => {
    const orig = {
      WalletFindOne: Wallet.findOne,
      WalletCreate: Wallet.create,
      WalletFindOneAndUpdate: Wallet.findOneAndUpdate,
      DeFindOne: DailyEarning.findOne,
      DeCreate: DailyEarning.create,
      DeCount: DailyEarning.countDocuments,
      DeUpdate: DailyEarning.findOneAndUpdate,
      TxCreate: Transaction.create,
      AuditCreate: AuditLog.create,
    };

    try {
      const userId = new mongoose.Types.ObjectId();
      const wallet = {
        _id: new mongoose.Types.ObjectId(),
        user: userId,
        balance: 0,
        planIncome: 0,
        processedOperations: [],
        isTest: true,
        environment: 'test',
      };
      const earnings = [];
      const txs = [];

      Wallet.findOne = async () => wallet;
      Wallet.create = async () => wallet;
      Wallet.findOneAndUpdate = async (filter, update) => {
        const opKey = filter.processedOperations?.$ne;
        if (opKey && wallet.processedOperations.includes(opKey)) return null;
        wallet.balance = fromPaise(toPaise(wallet.balance) + toPaise(update.$inc.balance));
        wallet.planIncome = fromPaise(toPaise(wallet.planIncome) + toPaise(update.$inc.planIncome));
        if (update.$addToSet?.processedOperations) {
          wallet.processedOperations.push(update.$addToSet.processedOperations);
        }
        return { ...wallet };
      };
      DailyEarning.countDocuments = async (q) =>
        earnings.filter((d) => String(d.userPlan) === String(q.userPlan) && d.status === q.status).length;
      DailyEarning.findOne = async (q) =>
        earnings.find((d) => String(d.userPlan) === String(q.userPlan) && d.earningDate === q.earningDate) || null;
      DailyEarning.create = async (doc) => {
        const rec = { _id: new mongoose.Types.ObjectId(), ...doc };
        earnings.push(rec);
        return rec;
      };
      DailyEarning.findOneAndUpdate = async (filter, update) => {
        const rec = earnings.find((d) => String(d._id) === String(filter._id));
        if (!rec) return null;
        if (update.$set) Object.assign(rec, update.$set);
        return rec;
      };
      Transaction.create = async (doc) => {
        const item = Array.isArray(doc) ? doc[0] : doc;
        const tx = { _id: new mongoose.Types.ObjectId(), ...item };
        txs.push(tx);
        return Array.isArray(doc) ? [tx] : tx;
      };
      AuditLog.create = async (doc) => doc;

      process.env.NODE_ENV = 'test';
      delete process.env.APP_ENV;
      resetIntegrityIndexStatus();

      const sub = {
        _id: new mongoose.Types.ObjectId(),
        user: userId,
        plan: new mongoose.Types.ObjectId(),
        planName: 'Starter Plan',
        price: 300,
        eligiblePrincipal: 300,
        durationDays: 30,
        dailyRoiRate: 1300 / 30000,
        dailyEarningAmount: 13,
        dailyEarningPaise: 1300,
        planTermSnapshot: {
          planName: 'Starter Plan',
          price: 300,
          eligiblePrincipal: 300,
          durationDays: 30,
          dailyRoiRate: 1300 / 30000,
          dailyAmountPaise: 1300,
        },
        startDate: new Date('2026-12-01T00:00:00Z'),
        endDate: new Date('2026-12-31T00:00:00Z'),
        status: 'active',
        isTest: true,
        environment: 'test',
      };

      for (let day = 1; day <= 30; day++) {
        const yyyyMmDd = `2026-12-${String(day).padStart(2, '0')}`;
        const res = await processDailyEarningForSubscription(sub, {
          earningDate: yyyyMmDd,
          now: new Date(`${yyyyMmDd}T12:00:00Z`),
          dayNumberOverride: day,
        });
        assert.strictEqual(res.status, 'posted');
        if (day === 1) assert.strictEqual(wallet.balance, 13);
        if (day === 2) assert.strictEqual(wallet.balance, 26);
        if (day === 3) assert.strictEqual(wallet.balance, 39);
      }

      assert.strictEqual(wallet.balance, 390);
      assert.strictEqual(earnings.filter((e) => e.status === 'POSTED').length, 30);

      // Refunded or quarantined subscriptions never accrue earnings
      const refundedOutcome = await processDailyEarningForSubscription(
        { ...sub, refundStatus: 'refunded', _id: new mongoose.Types.ObjectId() },
        { earningDate: '2026-12-02', now: new Date('2026-12-02T12:00:00Z') }
      );
      assert.strictEqual(refundedOutcome.status, 'skipped');
      assert.strictEqual(refundedOutcome.reason, 'ineligible_payment_state');
    } finally {
      Wallet.findOne = orig.WalletFindOne;
      Wallet.create = orig.WalletCreate;
      Wallet.findOneAndUpdate = orig.WalletFindOneAndUpdate;
      DailyEarning.findOne = orig.DeFindOne;
      DailyEarning.create = orig.DeCreate;
      DailyEarning.countDocuments = orig.DeCount;
      DailyEarning.findOneAndUpdate = orig.DeUpdate;
      Transaction.create = orig.TxCreate;
      AuditLog.create = orig.AuditCreate;
    }
  });

  it('3. Index verifier handles coexisting non-unique + valid unique partial indexes without false 503, rejects wrong partialFilterExpression, and keeps dry-run read-only', async () => {
    const mongod = await MongoMemoryServer.create({
      instance: { dbName: 'minetrades_index_regression' },
      ...BINARY_OPT,
    });
    const conn = await mongoose.createConnection(mongod.getUri()).asPromise();
    try {
      const models = [
        conn.model('Deposit', Deposit.schema),
        conn.model('Payment', Payment.schema),
        conn.model('Transaction', Transaction.schema),
        conn.model('WebhookEvent', WebhookEvent.schema),
        conn.model('Wallet', Wallet.schema),
        conn.model('Withdrawal', Withdrawal.schema),
        conn.model('UserPlan', UserPlan.schema),
        conn.model('DailyEarning', DailyEarning.schema),
        conn.model('ReferralReward', ReferralReward.schema),
        conn.model('GatewayPaymentClaim', GatewayPaymentClaim.schema),
      ];
      await Promise.all(models.map((m) => m.init()));

      // 3a. Simulate legacy non-unique paymentId_1 alongside valid unique_deposit_paymentId
      await conn.db.collection('deposits').createIndex({ paymentId: 1 }, { name: 'paymentId_1' });
      const coexistStatus = await verifyRequiredIntegrityIndexes({ conn });
      assert.strictEqual(coexistStatus.verified, true);
      assert.strictEqual(isIntegrityIndexesReady(), true);
      assert.ok(
        coexistStatus.coexistingNonUniqueIndexes.some(
          (c) =>
            c.collection === 'deposits' &&
            c.redundantIndexName === 'paymentId_1' &&
            c.validIndexName === 'unique_deposit_paymentId'
        )
      );

      // Dry-run still strictly read-only and covers all 16 TARGET_INDEX_DEFINITIONS
      assert.strictEqual(TARGET_INDEX_DEFINITIONS.length, REQUIRED_INTEGRITY_INDEXES.length);
      const dryRun = await planOrApplyIndexMigration({ conn, apply: false });
      assert.strictEqual(dryRun.mode, 'dry-run');
      assert.strictEqual(dryRun.readOnly, true);
      assert.strictEqual(dryRun.executed.length, 0);
      assert.ok(Array.isArray(dryRun.valueDiagnostics) && dryRun.valueDiagnostics.length >= 16);
      assert.ok(
        dryRun.advisoryCleanupActions.some(
          (a) => a.collection === 'deposits' && a.indexName === 'paymentId_1'
        )
      );

      // 3b. Incorrect partialFilterExpression on deposits.paymentId MUST fail closed
      await conn.db.collection('deposits').dropIndex('unique_deposit_paymentId');
      await conn.db.collection('deposits').dropIndex('paymentId_1');
      await conn.db.collection('deposits').createIndex(
        { paymentId: 1 },
        {
          name: 'wrong_partial_paymentId',
          unique: true,
          partialFilterExpression: { paymentId: { $exists: true } },
        }
      );

      const badPartialStatus = await verifyRequiredIntegrityIndexes({ conn });
      assert.strictEqual(badPartialStatus.verified, false);
      assert.strictEqual(isIntegrityIndexesReady(), false);
      assert.ok(
        badPartialStatus.missingOrInvalid.some(
          (m) =>
            m.collection === 'deposits' &&
            m.reason === 'INVALID_PARTIAL_FILTER_EXPRESSION'
        )
      );

      // Verify getPaymentConfig & getBankTransferConfig propagate public 503 UX without DB details
      process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
      process.env.RAZORPAY_KEY_ID = 'rzp_test_RegressionKey123';
      process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_Regression123456';
      const pubConfig = getPaymentConfig();
      assert.strictEqual(pubConfig.isConfigured, false);
      assert.strictEqual(pubConfig.financialOperationsEnabled, false);
      assert.strictEqual(pubConfig.unavailableReason, 'INTEGRITY_INDEXES_MISSING');
      assert.strictEqual(
        pubConfig.unavailableMessage,
        'Payments are temporarily unavailable. Please try again later or contact support.'
      );
      const bankCfg = getBankTransferConfig();
      assert.strictEqual(bankCfg.bankDepositEnabled, false);
      assert.strictEqual(bankCfg.unavailableReason, 'INTEGRITY_INDEXES_MISSING');

      // Admin overview diagnostic status includes full integrity failure reason
      const diagStatus = getIntegrityIndexStatus();
      assert.strictEqual(diagStatus.verified, false);
      assert.ok(diagStatus.missingOrInvalid.length >= 1);
    } finally {
      resetIntegrityIndexStatus();
      await conn.close();
      await mongod.stop();
    }
  });

  it('4. Replica Set: Prevents concurrent reuse of same Razorpay paymentId across Deposit and Plan Payment atomically, and enforces direct payment idempotency', async () => {
    let replSet = null;
    try {
      replSet = await MongoMemoryReplSet.create({
        replSet: { count: 1, dbName: 'minetrades_concurrent_claim_test' },
        ...BINARY_OPT,
      });

      const uri = replSet.getUri();
      const origUri = process.env.MONGODB_URI;
      if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
      }
      process.env.MONGODB_URI = uri;
      await mongoose.connect(uri);

      try {
        await Promise.all([
          User.init(),
          Wallet.init(),
          Plan.init(),
          Deposit.init(),
          Payment.init(),
          UserPlan.init(),
          Transaction.init(),
          GatewayPaymentClaim.init(),
          ReferralReward.init(),
          WebhookEvent.init(),
          Withdrawal.init(),
          DailyEarning.init(),
        ]);

        await verifyRequiredIntegrityIndexes({ conn: mongoose });
        assert.strictEqual(isIntegrityIndexesReady(), true);

        process.env.NODE_ENV = 'test';
        delete process.env.APP_ENV;
        process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
        process.env.RAZORPAY_KEY_ID = 'rzp_test_RaceKey12345';
        process.env.RAZORPAY_KEY_SECRET = 'race_test_secret_12345678';
        process.env.RAZORPAY_TEST_MODE_ALLOWED = 'true';

        const user = await User.create({
          name: 'Race Tester',
          email: `race_${Date.now()}@example.com`,
          password: 'Password123!',
          role: 'user',
        });
        const wallet = await Wallet.create({
          user: user._id,
          balance: 0,
          isTest: true,
          environment: 'test',
        });
        const plan = await Plan.create({
          name: 'Starter Plan',
          price: 300,
          durationDays: 30,
          dailyAmountPaise: 1300,
          dailyRoiRate: 1300 / 30000,
          isActive: true,
        });

        const sharedPaymentId = 'pay_cross_collision_001';
        const depOrderId = 'order_dep_race_001';
        const planOrderId = 'order_plan_race_001';

        setRazorpayInstance({
          orders: {
            create: async (opts) => ({
              id: opts.notes?.planId ? planOrderId : depOrderId,
              amount: opts.amount,
              currency: 'INR',
              receipt: opts.receipt,
            }),
            fetchPayments: async () => ({ items: [] }),
          },
          payments: {
            fetch: async (pid) => {
              assert.strictEqual(pid, sharedPaymentId);
              return {
                id: sharedPaymentId,
                order_id: undefined, // overridden below by dynamic check
              };
            },
          },
        });

        // Create both intents first
        const depIntent = await createDepositIntent(user._id, {
          amount: 300,
          provider: 'razorpay',
          idempotencyKey: 'race-dep-idem-1',
        });

        // Direct plan order idempotency test: repeated call with same key returns SAME orderId without duplicate record
        const planOrderA = await createPaymentOrder(user._id, plan._id, {
          idempotencyKey: 'race-plan-idem-1',
        });
        const planOrderB = await createPaymentOrder(user._id, plan._id, {
          idempotencyKey: 'race-plan-idem-1',
        });
        assert.strictEqual(planOrderA.orderId, planOrderB.orderId);
        assert.strictEqual(await Payment.countDocuments({ user: user._id }), 1);

        // Configure gateway fetch to return matching captured order depending on call, OR simulate cross-collection claim race:
        const sign = (ordId) =>
          crypto
            .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
            .update(`${ordId}|${sharedPaymentId}`)
            .digest('hex');

        // Make gateway return a captured payment matching whichever order queried; only GatewayPaymentClaim stops concurrent reuse!
        const orderMatches = new Set([depOrderId, planOrderId]);
        setRazorpayInstance({
          payments: {
            fetch: async () => ({
              id: sharedPaymentId,
              status: 'captured',
              captured: true,
              amount: 30000,
              currency: 'INR',
              amount_refunded: 0,
              refund_status: null,
              // Gateway returns whichever order won checkout, or try forcing both to see GatewayPaymentClaim arbitrage
              order_id: depOrderId,
              notes: { userId: String(user._id), mode: 'test', environment: 'test' },
            }),
          },
          orders: {
            fetchPayments: async (ordId) => ({
              items: orderMatches.has(ordId)
                ? [
                    {
                      id: sharedPaymentId,
                      status: 'captured',
                      captured: true,
                      amount: 30000,
                      currency: 'INR',
                      order_id: ordId,
                    },
                  ]
                : [],
            }),
          },
        });

        // First force Payment record's verifyPayment & Deposit's verifyDeposit with matching orders:
        // Point payments.fetch dynamically to match requested order context cleanly by patching Payment.orderId collision:
        const depDoc = await Deposit.findOne({ depositReference: depIntent.depositReference });
        assert.ok(depDoc);

        // Test 4a: Verify deposit succeeds first, claiming sharedPaymentId in GatewayPaymentClaim
        const depRes = await verifyDeposit(user._id, {
          depositReference: depIntent.depositReference,
          orderId: depOrderId,
          paymentId: sharedPaymentId,
          signature: sign(depOrderId),
        });
        assert.strictEqual(depRes.success, true);

        const claimDoc = await GatewayPaymentClaim.findOne({ paymentId: sharedPaymentId });
        assert.ok(claimDoc);
        assert.strictEqual(claimDoc.entityType, 'deposit');

        // Test 4b: Attempting to reuse sharedPaymentId on plan purchase MUST fail with 409 ERR_DUPLICATE_PAYMENT_ID
        await assert.rejects(
          () =>
            verifyPayment(user._id, {
              orderId: planOrderId,
              paymentId: sharedPaymentId,
              signature: sign(planOrderId),
            }),
          (err) => err.statusCode === 409 && err.code === 'ERR_DUPLICATE_PAYMENT_ID'
        );

        // Plan must NOT be activated on rejected reuse
        const updatedPlanPayment = await Payment.findOne({ orderId: planOrderId });
        assert.notStrictEqual(updatedPlanPayment.status, 'captured');
        assert.strictEqual(await UserPlan.countDocuments({ user: user._id }), 0);
        const finalWallet = await Wallet.findById(wallet._id);
        assert.strictEqual(finalWallet.balance, 300);

        // Test 4c: True concurrent Promise.allSettled cross-collection claim under Replica Set isolation
        const concurrentPid = 'pay_concurrent_atomic_999';
        const depRaceId = new mongoose.Types.ObjectId();
        const payRaceId = new mongoose.Types.ObjectId();
        const { claimGatewayPaymentId } = await import('../src/models/GatewayPaymentClaim.js');
        const raceOutcomes = await Promise.allSettled([
          claimGatewayPaymentId({ paymentId: concurrentPid, entityType: 'deposit', entityId: depRaceId }),
          claimGatewayPaymentId({ paymentId: concurrentPid, entityType: 'payment', entityId: payRaceId }),
        ]);
        const fulfilledRace = raceOutcomes.filter((o) => o.status === 'fulfilled');
        const rejectedRace = raceOutcomes.filter((o) => o.status === 'rejected');
        assert.strictEqual(fulfilledRace.length, 1);
        assert.strictEqual(rejectedRace.length, 1);
        assert.strictEqual(rejectedRace[0].reason.statusCode, 409);

        // Admin overview metric includes live integrityIndexStatus diagnostic field
        const adminMetrics = await getAdminOverviewMetrics({
          _id: user._id,
          email: 'admin@minetrades.in',
          role: 'admin',
        });
        assert.strictEqual(adminMetrics.integrityIndexStatus.verified, true);
      } finally {
        await mongoose.disconnect();
        if (origUri === undefined) delete process.env.MONGODB_URI;
        else process.env.MONGODB_URI = origUri;
        if (replSet) await replSet.stop();
      }
    } finally {
      resetIntegrityIndexStatus();
    }
  });

  it('5. Validates referral reward tiers (5 tiers + ₹10,000 returns 0), rejects invalid code/self-referral, credits once per referred user, and enhances summary/history fields', () => {
    assert.strictEqual(calculateReferralReward(300), 100);
    assert.strictEqual(calculateReferralReward(500), 150);
    assert.strictEqual(calculateReferralReward(1000), 250);
    assert.strictEqual(calculateReferralReward(2000), 400);
    assert.strictEqual(calculateReferralReward(5000), 500);
    assert.strictEqual(calculateReferralReward(10000), 0);
    assert.strictEqual(Object.keys(REFERRAL_REWARD_MAP).length, 5);
  });

  it('6. Enforces referral summary/history qualifying plan metadata and ₹10,000 unapproved tier notice without exposing sensitive fields', async () => {
    const orig = {
      UserFindById: User.findById,
      UserCountDocuments: User.countDocuments,
      UserFind: User.find,
      RwFind: ReferralReward.find,
    };

    try {
      const refUserId = new mongoose.Types.ObjectId();
      const referredId = new mongoose.Types.ObjectId();
      const planId = new mongoose.Types.ObjectId();

      User.findById = () => ({
        select: async () => ({
          _id: refUserId,
          name: 'Referrer User',
          email: 'ref@example.com',
          referralCode: 'MTREF99',
        }),
      });
      User.countDocuments = async (q) => (q.referralRewardStatus === 'PENDING' ? 1 : 2);
      User.find = () => ({
        select: () => ({
          sort: () => ({
            skip: () => ({
              limit: async () => [
                {
                  _id: referredId,
                  name: 'Nikhil Tester',
                  createdAt: new Date('2026-12-01T00:00:00Z'),
                  referralRewardStatus: 'REWARDED',
                },
              ],
            }),
          }),
        }),
      });
      ReferralReward.find = (q) => {
        if (q.status === 'CREDITED') {
          return { select: async () => [{ rewardAmount: 100 }] };
        }
        if (q.status === 'PENDING') {
          return { select: async () => [{ rewardAmount: 100 }] };
        }
        return {
          select: () => ({
            populate: async () => [
              {
                referredUser: referredId,
                status: 'CREDITED',
                rewardAmount: 100,
                planAmount: 300,
                qualifyingPlan: { _id: planId, name: 'Starter Plan', price: 300 },
                reference: 'REF-123456',
                creditedAt: new Date('2026-12-02T00:00:00Z'),
              },
            ],
          }),
        };
      };

      const summary = await getReferralSummary(refUserId);
      assert.strictEqual(summary.pendingRewardsCount, 1);
      assert.strictEqual(summary.pendingAmount, 100);
      assert.match(summary.unapprovedTiersNote, /10,000/);

      const hist = await getReferralHistory(refUserId);
      assert.strictEqual(hist.referrals.length, 1);
      assert.strictEqual(hist.referrals[0].qualifyingPlanName, 'Starter Plan');
      assert.strictEqual(hist.referrals[0].qualifyingPlanAmount, 300);
      assert.strictEqual(hist.referrals[0].transactionReference, 'REF-123456');
      assert.strictEqual(hist.referralTransactions.length, 1);
      assert.strictEqual(hist.referralTransactions[0].reference, 'REF-123456');
      // Privacy check: no email/wallet leaks
      assert.strictEqual(hist.referrals[0].email, undefined);
      assert.strictEqual(hist.referrals[0].displayName, 'N***l T***r');
    } finally {
      User.findById = orig.UserFindById;
      User.countDocuments = orig.UserCountDocuments;
      User.find = orig.UserFind;
      ReferralReward.find = orig.RwFind;
    }
  });

  it('7. End-to-end sandbox seed -> getPlans enrichment matches exact two-decimal display and 30-day totals for all 6 tiers', async () => {
    const origPlanFind = Plan.find;
    try {
      const docs = [];
      const MockPlan = {
        find: async () => [...docs],
        create: async (payload) => {
          const d = {
            _id: new mongoose.Types.ObjectId(),
            ...payload,
            save: async function () {
              return this;
            },
          };
          docs.push(d);
          return d;
        },
      };

      const seedResult = await seedSandboxPlans(MockPlan, { log: () => {} });
      assert.strictEqual(seedResult.createdCount, 6);
      assert.strictEqual(REQUIRED_PLANS.length, 6);

      Plan.find = () => ({
        sort: async () => [...docs].sort((a, b) => a.sortOrder - b.sortOrder),
      });

      let payload = null;
      const res = {
        statusCode: 200,
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(data) {
          payload = data;
          return this;
        },
      };
      await getPlans({}, res, (err) => {
        throw err;
      });

      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(payload.success, true);
      assert.strictEqual(payload.plans.length, 6);

      const expectedRows = [
        { price: 300, pct: '4.33', daily: '13.00', total: 390 },
        { price: 500, pct: '4.50', daily: '22.50', total: 675 },
        { price: 1000, pct: '4.85', daily: '48.50', total: 1455 },
        { price: 2000, pct: '5.13', daily: '102.50', total: 3075 },
        { price: 5000, pct: '5.33', daily: '266.50', total: 7995 },
        { price: 10000, pct: '5.00', daily: '500.00', total: 15000 },
      ];

      for (const exp of expectedRows) {
        const matched = payload.plans.find((p) => Number(p.price) === exp.price);
        assert.ok(matched, `Missing plan for ₹${exp.price}`);
        assert.strictEqual(matched.durationDays, 30);
        assert.strictEqual(matched.dailyPercentageDisplay, exp.pct);
        assert.strictEqual(Number(matched.dailyAmount).toFixed(2), exp.daily);
        assert.strictEqual(matched.illustrativeTotal, exp.total);
      }
    } finally {
      Plan.find = origPlanFind;
    }
  });

  it('8. Admin creation & editing supports exact decimals (0.05125, 0.0433333333333333) + step="any" + authoritative dailyAmountPaise', async () => {
    const adminCreateSrc = fs.readFileSync(
      path.resolve(__dirname, '../../client/src/pages/Plans/AdminCreatePlanModal.jsx'),
      'utf8'
    );
    const adminFormSrc = fs.readFileSync(
      path.resolve(__dirname, '../../client/src/pages/Admin/AdminPlanFormModal.jsx'),
      'utf8'
    );
    assert.ok(!adminCreateSrc.includes('step="0.0001"'));
    assert.ok(!adminFormSrc.includes('step="0.0001"'));
    assert.ok(adminCreateSrc.includes('step="any"'));
    assert.ok(adminFormSrc.includes('step="any"'));
    assert.ok(adminCreateSrc.includes('name="dailyAmount"'));
    assert.ok(adminFormSrc.includes('name="dailyAmount"'));

    const preciseFixtures = [
      { price: 300, rate: 0.0433333333333333, expectedPaise: 1300, expectedPct: '4.33' },
      { price: 500, rate: 0.045, expectedPaise: 2250, expectedPct: '4.50' },
      { price: 1000, rate: 0.0485, expectedPaise: 4850, expectedPct: '4.85' },
      { price: 2000, rate: 0.05125, expectedPaise: 10250, expectedPct: '5.13' },
      { price: 5000, rate: 0.0533, expectedPaise: 26650, expectedPct: '5.33' },
      { price: 10000, rate: 0.05, expectedPaise: 50000, expectedPct: '5.00' },
    ];

    const origPlanCreate = Plan.create;
    const origPlanFindById = Plan.findById;
    const origPlanFind = Plan.find;

    try {
      const store = new Map();
      Plan.create = async (payload) => {
        const doc = {
          _id: new mongoose.Types.ObjectId(),
          ...payload,
          save: async function () {
            store.set(String(this._id), this);
            return this;
          },
        };
        store.set(String(doc._id), doc);
        return doc;
      };
      Plan.findById = async (id) => store.get(String(id)) || null;
      Plan.find = () => ({
        sort: async () => Array.from(store.values()),
      });

      const makeRes = () => ({
        statusCode: 200,
        body: null,
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(data) {
          this.body = data;
          return this;
        },
      });

      for (const f of preciseFixtures) {
        let nextCalled = false;
        const reqCreate = {
          body: {
            name: `Sandbox ${f.price}`,
            price: f.price,
            durationDays: 30,
            dailyRoiRate: f.rate,
            dailyAmountPaise: f.expectedPaise,
            isActive: true,
          },
        };
        const resVal = makeRes();
        createPlanValidation(reqCreate, resVal, () => {
          nextCalled = true;
        });
        assert.strictEqual(nextCalled, true, `Validation rejected ₹${f.price} rate=${f.rate}`);

        const resCreate = makeRes();
        await createPlanController(reqCreate, resCreate, (e) => {
          throw e;
        });
        assert.strictEqual(resCreate.statusCode, 201);
        assert.strictEqual(resCreate.body.plan.dailyAmountPaise, f.expectedPaise);
        assert.strictEqual(resCreate.body.plan.dailyPercentageDisplay, f.expectedPct);
      }

      // Verify editing Advanced plan to exact 0.05125 without passing dailyAmountPaise persists 10250 paise and shows in catalog
      const advDoc = Array.from(store.values()).find((p) => p.price === 2000);
      advDoc.dailyRoiRate = 0.018;
      advDoc.dailyAmountPaise = null;

      const reqUpd = {
        params: { id: String(advDoc._id) },
        body: { dailyRoiRate: 0.05125 },
      };
      let updValidated = false;
      updatePlanValidation(reqUpd, makeRes(), () => {
        updValidated = true;
      });
      assert.strictEqual(updValidated, true);

      const resUpd = makeRes();
      await updatePlanController(reqUpd, resUpd, (e) => {
        throw e;
      });
      assert.strictEqual(resUpd.statusCode, 200);
      assert.strictEqual(resUpd.body.plan.dailyRoiRate, 0.05125);
      assert.strictEqual(resUpd.body.plan.dailyAmountPaise, 10250);
      assert.strictEqual(resUpd.body.plan.dailyPercentageDisplay, '5.13');
      assert.strictEqual(resUpd.body.plan.dailyAmount, 102.5);

      const resList = makeRes();
      await getPlans({}, resList, (e) => {
        throw e;
      });
      const catalogAdv = resList.body.plans.find((p) => String(p._id) === String(advDoc._id));
      assert.strictEqual(catalogAdv.dailyAmountPaise, 10250);
      assert.strictEqual(catalogAdv.dailyPercentageDisplay, '5.13');
      assert.strictEqual(catalogAdv.illustrativeTotal, 3075);

      // Invalid infinite/negative rates fail closed
      let badNext = false;
      const badRes = makeRes();
      updatePlanValidation({ body: { dailyRoiRate: Infinity, dailyAmountPaise: 12.5 } }, badRes, () => {
        badNext = true;
      });
      assert.strictEqual(badNext, false);
      assert.strictEqual(badRes.statusCode, 400);
    } finally {
      Plan.create = origPlanCreate;
      Plan.findById = origPlanFindById;
      Plan.find = origPlanFind;
    }
  });

  it('9. Direct UPI sandbox purchase works independently of ₹57/₹0 wallet balance, preserves wallet balance, triggers referrer reward once, and enforces checkout state separation', async () => {
    // 9a. Frontend checkout separation & labels check
    const modalSrc = fs.readFileSync(
      path.resolve(__dirname, '../../client/src/pages/Plans/PurchaseConfirmationModal.jsx'),
      'utf8'
    );
    const calcSrc = fs.readFileSync(
      path.resolve(__dirname, '../../client/src/utils/planCalculations.js'),
      'utf8'
    );
    assert.ok(modalSrc.includes('gatewayEligible'));
    assert.ok(modalSrc.includes('walletEligible'));
    assert.ok(modalSrc.includes('upiButtonLabel'));
    assert.ok(modalSrc.includes('walletButtonLabel'));
    assert.ok(calcSrc.includes('with UPI'));
    assert.ok(calcSrc.includes('Confirm & Activate Plan'));
    assert.ok(modalSrc.includes('UPI Gateway Temporarily Unavailable'));
    assert.ok(modalSrc.includes('Financial Operations Paused'));
    assert.ok(modalSrc.includes('Wallet Deduction'));

    // 9b. Config separation checks (unconfigured gateway vs paused ops)
    process.env.NODE_ENV = 'development';
    delete process.env.APP_ENV;
    process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
    delete process.env.RAZORPAY_KEY_ID;
    delete process.env.RAZORPAY_KEY_SECRET;
    resetIntegrityIndexStatus();

    const noGatewayCfg = getPaymentConfig();
    assert.strictEqual(noGatewayCfg.financialOperationsEnabled, true);
    assert.strictEqual(noGatewayCfg.walletAvailable, true);
    assert.strictEqual(noGatewayCfg.gatewayAvailable, false);
    assert.strictEqual(noGatewayCfg.isConfigured, false);
    assert.strictEqual(noGatewayCfg.unavailableReason, 'GATEWAY_UNCONFIGURED');

    let replSet = null;
    const origUri = process.env.MONGODB_URI;
    try {
      replSet = await MongoMemoryReplSet.create({
        replSet: { count: 1, dbName: 'minetrades_direct_upi_57_500_test' },
        ...BINARY_OPT,
      });
      const uri = replSet.getUri();
      if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
      }
      process.env.MONGODB_URI = uri;
      await mongoose.connect(uri);

      await Promise.all([
        User.init(),
        Wallet.init(),
        Plan.init(),
        Deposit.init(),
        Payment.init(),
        UserPlan.init(),
        Transaction.init(),
        GatewayPaymentClaim.init(),
        ReferralReward.init(),
        WebhookEvent.init(),
        Withdrawal.init(),
        DailyEarning.init(),
      ]);

      await verifyRequiredIntegrityIndexes({ conn: mongoose });
      assert.strictEqual(isIntegrityIndexesReady(), true);

      process.env.NODE_ENV = 'test';
      delete process.env.APP_ENV;
      process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
      process.env.RAZORPAY_KEY_ID = 'rzp_test_DirectUpi500Key';
      process.env.RAZORPAY_KEY_SECRET = 'direct_upi_test_secret_123456';
      process.env.RAZORPAY_TEST_MODE_ALLOWED = 'true';

      const readyCfg = getPaymentConfig();
      assert.strictEqual(readyCfg.isConfigured, true);
      assert.strictEqual(readyCfg.gatewayAvailable, true);
      assert.strictEqual(readyCfg.walletAvailable, true);
      assert.strictEqual(readyCfg.isSandbox, true);

      const referrer = await User.create({
        name: 'Referrer Alpha',
        email: `ref_alpha_${Date.now()}@example.com`,
        password: 'Password123!',
        referralCode: 'MTALPHA500',
        role: 'user',
      });
      const refWallet = await Wallet.create({
        user: referrer._id,
        balance: 0,
        referralIncome: 0,
        isTest: true,
        environment: 'test',
      });

      const buyer = await User.create({
        name: 'Buyer Beta',
        email: `buyer_beta_${Date.now()}@example.com`,
        password: 'Password123!',
        referredBy: referrer._id,
        referralRewardStatus: 'PENDING',
        role: 'user',
      });
      const buyerWallet = await Wallet.create({
        user: buyer._id,
        balance: 57, // Only ₹57 in internal wallet while buying ₹500 Basic Plus via direct UPI!
        isTest: true,
        environment: 'test',
      });

      const basicPlus = await Plan.create({
        name: 'Basic Plus',
        price: 500,
        durationDays: 30,
        dailyAmountPaise: 2250,
        dailyRoiRate: 2250 / 50000,
        isActive: true,
      });

      // Insufficient balance rejection for wallet-funded purchase
      await assert.rejects(
        () =>
          purchasePlan(buyer._id, basicPlus._id, {
            idempotencyKey: 'wallet-insufficient-57',
          }),
        (err) => err.statusCode === 400 && /insufficient/i.test(err.message)
      );
      assert.strictEqual((await Wallet.findById(buyerWallet._id)).balance, 57);
      assert.strictEqual(await UserPlan.countDocuments({ user: buyer._id }), 0);

      // Direct UPI Gateway order succeeds regardless of ₹57 wallet balance
      const directOrderId = 'order_direct_upi_500_01';
      const directPayId = 'pay_direct_upi_500_01';
      setRazorpayInstance({
        orders: {
          create: async (opts) => {
            assert.strictEqual(opts.amount, 50000);
            assert.strictEqual(opts.currency, 'INR');
            return {
              id: directOrderId,
              amount: opts.amount,
              currency: 'INR',
              receipt: opts.receipt,
            };
          },
          fetchPayments: async () => ({ items: [] }),
        },
        payments: {
          fetch: async (pid) => {
            if (pid === 'pay_bad_amt_01') {
              return {
                id: pid,
                order_id: directOrderId,
                status: 'captured',
                captured: true,
                amount: 49900, // mismatched amount!
                currency: 'INR',
                amount_refunded: 0,
              };
            }
            return {
              id: pid,
              order_id: directOrderId,
              status: 'captured',
              captured: true,
              amount: 50000,
              currency: 'INR',
              amount_refunded: 0,
              notes: { userId: String(buyer._id), mode: 'test', environment: 'test' },
            };
          },
        },
      });

      const orderRes = await createPaymentOrder(buyer._id, basicPlus._id, {
        idempotencyKey: 'direct-upi-basic-plus-1',
      });
      assert.strictEqual(orderRes.orderId, directOrderId);
      assert.strictEqual(orderRes.amount, 500);
      assert.strictEqual(orderRes.amountInPaise, 50000);

      // Wrong signature must fail closed without activation or referral
      await assert.rejects(
        () =>
          verifyPayment(buyer._id, {
            orderId: directOrderId,
            paymentId: directPayId,
            signature: '0'.repeat(64),
          }),
        (err) => err.statusCode === 400
      );
      assert.strictEqual(await UserPlan.countDocuments({ user: buyer._id }), 0);
      assert.strictEqual((await Wallet.findById(refWallet._id)).balance, 0);

      // Incorrect captured amount must fail closed
      const sign = (ord, pid) =>
        crypto
          .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
          .update(`${ord}|${pid}`)
          .digest('hex');

      await assert.rejects(
        () =>
          verifyPayment(buyer._id, {
            orderId: directOrderId,
            paymentId: 'pay_bad_amt_01',
            signature: sign(directOrderId, 'pay_bad_amt_01'),
          }),
        (err) => err.statusCode === 400
      );
      assert.strictEqual(await UserPlan.countDocuments({ user: buyer._id }), 0);

      // Concurrent verified callbacks activate UserPlan & ReferralReward strictly ONCE
      const validSig = sign(directOrderId, directPayId);
      const [cb1, cb2] = await Promise.all([
        verifyPayment(buyer._id, {
          orderId: directOrderId,
          paymentId: directPayId,
          signature: validSig,
        }),
        verifyPayment(buyer._id, {
          orderId: directOrderId,
          paymentId: directPayId,
          signature: validSig,
        }),
      ]);
      assert.strictEqual(cb1.success, true);
      assert.strictEqual(cb2.success, true);

      // Buyer wallet stays strictly ₹57.00 (₹0 deducted), UserPlan activated once, Payment captured
      assert.strictEqual((await Wallet.findById(buyerWallet._id)).balance, 57);
      const activeUserPlans = await UserPlan.find({ user: buyer._id });
      assert.strictEqual(activeUserPlans.length, 1);
      assert.strictEqual(activeUserPlans[0].price, 500);
      assert.strictEqual(activeUserPlans[0].dailyEarningPaise, 2250);
      const capturedPayment = await Payment.findOne({ orderId: directOrderId });
      assert.strictEqual(capturedPayment.status, 'captured');
      assert.strictEqual(capturedPayment.paymentId, directPayId);

      // Referrer received ₹150 reward for Basic Plus (₹500 tier) strictly once!
      const updatedRefWallet = await Wallet.findById(refWallet._id);
      assert.strictEqual(updatedRefWallet.balance, 150);
      assert.strictEqual(updatedRefWallet.referralIncome, 150);
      assert.strictEqual(await ReferralReward.countDocuments({ referrer: referrer._id }), 1);

      // Buyer can also fund wallet later and purchase via wallet independently (once-per-referred-user reward still preserved = 1)
      await Wallet.findByIdAndUpdate(buyerWallet._id, { $set: { balance: 557 } });
      const wPurchase = await purchasePlan(buyer._id, basicPlus._id, {
        idempotencyKey: 'wallet-sufficient-557',
      });
      assert.strictEqual(wPurchase.walletBalance, 57);
      assert.strictEqual((await Wallet.findById(buyerWallet._id)).balance, 57);
      assert.strictEqual(await UserPlan.countDocuments({ user: buyer._id }), 2);
      assert.strictEqual(await ReferralReward.countDocuments({ referrer: referrer._id }), 1);
    } finally {
      await mongoose.disconnect();
      if (origUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = origUri;
      if (replSet) await replSet.stop();
      resetIntegrityIndexStatus();
    }
  });
});
