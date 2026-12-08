/**
 * Phase 3: Isolated Plan Schedule & Financial Precision Verification
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  calculateDailyEarning,
  calculatePlanMetrics as serverCalculatePlanMetrics,
  PLAN_RISK_DISCLOSURE,
} from '../src/utils/planCalculations.js';
import {
  calculatePlanMetrics as clientCalculatePlanMetrics,
} from '../../client/src/utils/planCalculations.js';
import { DEMO_PLAN_SCHEDULE, seedDemoPlansIdempotent } from './fixtures/demoPlanSchedule.js';
import { processDailyEarningForSubscription } from '../src/services/dailyEarningService.js';
import { Wallet } from '../src/models/Wallet.js';
import { DailyEarning } from '../src/models/DailyEarning.js';
import { Transaction } from '../src/models/Transaction.js';
import { UserPlan } from '../src/models/UserPlan.js';
import { AuditLog } from '../src/models/AuditLog.js';

describe('Phase 3 — Isolated 6-Tier Demo Plan Schedule & Calculation Precision', () => {
  let savedEnv;
  let origHooks;
  let wallets;
  let dailyEarnings;
  let transactions;
  let userPlans;

  before(() => {
    savedEnv = { ...process.env };
    origHooks = {
      WalletFindOne: Wallet.findOne,
      WalletCreate: Wallet.create,
      WalletFindOneAndUpdate: Wallet.findOneAndUpdate,
      DailyEarningCountDocuments: DailyEarning.countDocuments,
      DailyEarningFindOne: DailyEarning.findOne,
      DailyEarningCreate: DailyEarning.create,
      DailyEarningFindOneAndUpdate: DailyEarning.findOneAndUpdate,
      TransactionCreate: Transaction.create,
      UserPlanFindOneAndUpdate: UserPlan.findOneAndUpdate,
      AuditLogCreate: AuditLog.create,
    };
  });

  after(() => {
    Wallet.findOne = origHooks.WalletFindOne;
    Wallet.create = origHooks.WalletCreate;
    Wallet.findOneAndUpdate = origHooks.WalletFindOneAndUpdate;
    DailyEarning.countDocuments = origHooks.DailyEarningCountDocuments;
    DailyEarning.findOne = origHooks.DailyEarningFindOne;
    DailyEarning.create = origHooks.DailyEarningCreate;
    DailyEarning.findOneAndUpdate = origHooks.DailyEarningFindOneAndUpdate;
    Transaction.create = origHooks.TransactionCreate;
    UserPlan.findOneAndUpdate = origHooks.UserPlanFindOneAndUpdate;
    AuditLog.create = origHooks.AuditLogCreate;
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    delete process.env.APP_ENV;
    wallets = new Map();
    dailyEarnings = [];
    transactions = [];
    userPlans = new Map();

    Wallet.findOne = async (q) => wallets.get(String(q.user)) || null;
    Wallet.create = async (doc) => {
      const w = { _id: new mongoose.Types.ObjectId(), processedOperations: [], ...doc };
      wallets.set(String(w.user), w);
      return w;
    };
    Wallet.findOneAndUpdate = async (filter, update) => {
      const w = wallets.get(String(filter.user));
      if (!w) return null;
      const opKey = filter.processedOperations?.$ne;
      if (opKey && w.processedOperations.includes(opKey)) return null;
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
          w[k] = Math.round(((w[k] || 0) + v) * 100) / 100;
        }
      }
      if (update.$addToSet?.processedOperations) {
        w.processedOperations.push(update.$addToSet.processedOperations);
      }
      return { ...w };
    };

    DailyEarning.countDocuments = async (q) =>
      dailyEarnings.filter(
        (d) => String(d.userPlan) === String(q.userPlan) && d.status === q.status
      ).length;
    DailyEarning.findOne = async (q) =>
      dailyEarnings.find(
        (d) => String(d.userPlan) === String(q.userPlan) && d.earningDate === q.earningDate
      ) || null;
    DailyEarning.create = async (doc) => {
      const exists = dailyEarnings.some(
        (d) => String(d.userPlan) === String(doc.userPlan) && d.earningDate === doc.earningDate
      );
      if (exists) {
        const err = new Error('E11000 duplicate daily earning');
        err.code = 11000;
        throw err;
      }
      const rec = { _id: new mongoose.Types.ObjectId(), attempts: 1, ...doc };
      dailyEarnings.push(rec);
      return rec;
    };
    DailyEarning.findOneAndUpdate = async (filter, update) => {
      const rec = dailyEarnings.find((d) => String(d._id) === String(filter._id));
      if (!rec) return null;
      if (filter.status) {
        const matchesStatus = Array.isArray(filter.status.$in)
          ? filter.status.$in.includes(rec.status)
          : rec.status === filter.status;
        if (!matchesStatus) return null;
      }
      if (update.$set) Object.assign(rec, update.$set);
      if (update.$inc?.attempts) rec.attempts = (rec.attempts || 0) + update.$inc.attempts;
      return rec;
    };
    Transaction.create = async (doc) => {
      const item = Array.isArray(doc) ? doc[0] : doc;
      if (transactions.some((t) => t.reference === item.reference)) {
        const err = new Error('E11000 duplicate tx');
        err.code = 11000;
        throw err;
      }
      const tx = { _id: new mongoose.Types.ObjectId(), ...item };
      transactions.push(tx);
      return Array.isArray(doc) ? [tx] : tx;
    };
    UserPlan.findOneAndUpdate = async (filter, update) => {
      const up = userPlans.get(String(filter._id));
      if (!up || up.status !== filter.status) return null;
      Object.assign(up, update.$set);
      return up;
    };
    AuditLog.create = async (doc) => doc;
  });

  it('verifies exact daily returns, percentages, 2-decimal rounding, and frontend/backend parity for all 6 tiers', () => {
    assert.strictEqual(DEMO_PLAN_SCHEDULE.length, 6);
    assert.ok(DEMO_PLAN_SCHEDULE.some((p) => p.price === 10000));

    for (const tier of DEMO_PLAN_SCHEDULE) {
      const dailyCalc = calculateDailyEarning(tier.price, tier.dailyRoiRate);
      const serverMetrics = serverCalculatePlanMetrics(tier);
      const clientMetrics = clientCalculatePlanMetrics(tier);

      assert.strictEqual(dailyCalc.dailyAmount, tier.expectedDailyReturnInr);
      assert.strictEqual(serverMetrics.dailyAmount, tier.expectedDailyReturnInr);
      assert.strictEqual(clientMetrics.dailyAmount, tier.expectedDailyReturnInr);
      assert.strictEqual(serverMetrics.dailyAmountPaise, clientMetrics.dailyAmountPaise);
      assert.strictEqual(serverMetrics.dailyPercentage, clientMetrics.dailyPercentage);

      // Exact cumulative 30-day return using integer paise (zero float accumulation error)
      const expectedCumulative =
        Math.round(tier.expectedDailyReturnInr * 100 * tier.durationDays) / 100;
      assert.strictEqual(serverMetrics.illustrativeTotal, expectedCumulative);
      assert.strictEqual(clientMetrics.illustrativeTotal, expectedCumulative);
      assert.strictEqual(
        Number(serverMetrics.dailyAmount.toFixed(2)),
        serverMetrics.dailyAmount
      );
      assert.match(PLAN_RISK_DISCLOSURE, /not guaranteed/i);
    }
  });

  it('idempotently seeds the 6-tier fixture including INR 10,000 without duplicates', async () => {
    const store = [];
    const MockPlanModel = {
      find: async () => [...store],
      create: async (payload) => {
        const doc = {
          _id: new mongoose.Types.ObjectId(),
          ...payload,
          save: async function () {
            return this;
          },
        };
        store.push(doc);
        return doc;
      },
    };

    const first = await seedDemoPlansIdempotent(MockPlanModel);
    assert.strictEqual(first.created, 6);
    assert.strictEqual(store.length, 6);
    assert.ok(store.find((p) => p.price === 10000 && p.name === 'Enterprise'));

    const second = await seedDemoPlansIdempotent(MockPlanModel);
    assert.strictEqual(second.created, 0);
    assert.strictEqual(second.updated, 6);
    assert.strictEqual(store.length, 6);
  });

  it('settles exact 30-day earnings for INR 10,000 tier with zero duplicate credits, cross-env protection, and expired/inactive handling', async () => {
    const userId = new mongoose.Types.ObjectId();
    await Wallet.create({
      user: userId,
      balance: 0,
      planIncome: 0,
      isTest: true,
      environment: 'test',
    });

    const enterpriseTier = DEMO_PLAN_SCHEDULE.find((p) => p.price === 10000);
    const subId = new mongoose.Types.ObjectId();
    const startDate = new Date('2026-12-01T00:00:00Z');
    const endDate = new Date('2026-12-31T00:00:00Z');

    const sub = {
      _id: subId,
      user: userId,
      plan: new mongoose.Types.ObjectId(),
      planName: enterpriseTier.name,
      price: enterpriseTier.price,
      durationDays: enterpriseTier.durationDays,
      dailyRoiRate: enterpriseTier.dailyRoiRate,
      startDate,
      endDate,
      status: 'active',
      isTest: true,
      environment: 'test',
    };
    userPlans.set(String(subId), sub);

    // Concurrent calls on the same business date must credit strictly once
    const [r1, r2] = await Promise.all([
      processDailyEarningForSubscription(sub, {
        earningDate: '2026-12-05',
        now: new Date('2026-12-05T10:00:00Z'),
      }),
      processDailyEarningForSubscription(sub, {
        earningDate: '2026-12-05',
        now: new Date('2026-12-05T10:00:00Z'),
      }),
    ]);

    const postedCount = [r1, r2].filter((r) => r.status === 'posted').length;
    assert.strictEqual(postedCount, 1);
    assert.strictEqual(dailyEarnings.length, 1);
    assert.strictEqual(transactions.length, 1);
    assert.strictEqual(wallets.get(String(userId)).balance, 500);

    // Inactive subscription skipped cleanly
    const inactiveRes = await processDailyEarningForSubscription(
      { ...sub, status: 'cancelled' },
      { earningDate: '2026-12-06', now: new Date('2026-12-06T10:00:00Z') }
    );
    assert.strictEqual(inactiveRes.status, 'skipped');

    // Expired subscription is skipped and never credits
    const expiredRes = await processDailyEarningForSubscription(sub, {
      earningDate: '2027-01-05',
      now: new Date('2027-01-05T10:00:00Z'),
    });
    assert.strictEqual(expiredRes.status, 'skipped');
    assert.strictEqual(wallets.get(String(userId)).balance, 500);

    // Cross-environment protection: staging test sub blocked in production
    process.env.NODE_ENV = 'production';
    delete process.env.APP_ENV;
    const crossEnvRes = await processDailyEarningForSubscription(
      { ...sub, status: 'active', isTest: true, environment: 'staging' },
      { earningDate: '2026-12-07', now: new Date('2026-12-07T10:00:00Z') }
    );
    assert.strictEqual(crossEnvRes.status, 'skipped');
    assert.strictEqual(crossEnvRes.reason, 'test_subscription_blocked_in_production');
    assert.strictEqual(wallets.get(String(userId)).balance, 500);
  });
});
