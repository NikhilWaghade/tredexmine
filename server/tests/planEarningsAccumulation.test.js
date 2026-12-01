import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

import app from '../src/app.js';
import { Plan } from '../src/models/Plan.js';
import { UserPlan } from '../src/models/UserPlan.js';
import { User } from '../src/models/User.js';
import { Wallet } from '../src/models/Wallet.js';
import { Transaction } from '../src/models/Transaction.js';
import { DailyEarning } from '../src/models/DailyEarning.js';
import { AuditLog } from '../src/models/AuditLog.js';
import { RefreshToken } from '../src/models/RefreshToken.js';
import {
  PLAN_RISK_DISCLOSURE,
  toPaise,
  fromPaise,
  calculateDailyEarning,
  calculatePlanMetrics,
} from '../src/utils/planCalculations.js';
import { purchasePlan, updatePlan } from '../src/services/planService.js';
import {
  getConfiguredTimezone,
  getBusinessDateString,
  getEligibleMaturedDatesForSubscription,
  reconcileSubscriptionMissedEarnings,
  processDailyEarningForSubscription,
  runDailyEarningsBatch,
} from '../src/services/dailyEarningService.js';
import { getUserDashboard } from '../src/services/dashboardService.js';
import { generateAccessToken } from '../src/utils/tokenService.js';
import { calculatePlanMetrics as clientCalculatePlanMetrics } from '../../client/src/utils/planCalculations.js';

const APPROVED_PLANS = [
  { name: 'Starter', price: 300, durationDays: 30, dailyRoiRate: 0.01, expectedDaily: 3.0, expectedPercent: 1.0, expectedTotal: 90.0 },
  { name: 'Basic Plus', price: 500, durationDays: 30, dailyRoiRate: 0.012, expectedDaily: 6.0, expectedPercent: 1.2, expectedTotal: 180.0 },
  { name: 'Professional', price: 1000, durationDays: 30, dailyRoiRate: 0.015, expectedDaily: 15.0, expectedPercent: 1.5, expectedTotal: 450.0 },
  { name: 'Advanced', price: 2000, durationDays: 30, dailyRoiRate: 0.018, expectedDaily: 36.0, expectedPercent: 1.8, expectedTotal: 1080.0 },
  { name: 'Premium', price: 5000, durationDays: 30, dailyRoiRate: 0.02, expectedDaily: 100.0, expectedPercent: 2.0, expectedTotal: 3000.0 },
];

describe('Plan Earnings, Daily Accumulation & Dashboard Audit Tests', () => {
  let server;
  let baseUrl;

  // Deterministic in-memory mock stores with full Mongoose cleanup
  let userPlansStore;
  let walletsStore;
  let txsStore;
  let dailyEarningsStore;
  let auditLogsStore;
  let plansStore;
  let usersStore;
  let refreshTokensStore;

  const orig = {};

  before(async () => {
    orig.PlanFind = Plan.find;
    orig.PlanFindOne = Plan.findOne;
    orig.PlanFindById = Plan.findById;
    orig.UserPlanFind = UserPlan.find;
    orig.UserPlanFindOne = UserPlan.findOne;
    orig.UserPlanFindById = UserPlan.findById;
    orig.UserPlanFindOneAndUpdate = UserPlan.findOneAndUpdate;
    orig.UserPlanUpdateMany = UserPlan.updateMany;
    orig.UserPlanCreate = UserPlan.create;
    orig.WalletFindOne = Wallet.findOne;
    orig.WalletCreate = Wallet.create;
    orig.WalletFindOneAndUpdate = Wallet.findOneAndUpdate;
    orig.TxFind = Transaction.find;
    orig.TxFindOne = Transaction.findOne;
    orig.TxCreate = Transaction.create;
    orig.TxDelete = Transaction.findByIdAndDelete;
    orig.DeFind = DailyEarning.find;
    orig.DeFindOne = DailyEarning.findOne;
    orig.DeFindOneAndUpdate = DailyEarning.findOneAndUpdate;
    orig.DeCreate = DailyEarning.create;
    orig.DeCount = DailyEarning.countDocuments;
    orig.AuditCreate = AuditLog.create;
    orig.UserFindOne = User.findOne;
    orig.UserFindById = User.findById;
    orig.RtCreate = RefreshToken.create;
    orig.RtFindOne = RefreshToken.findOne;
    orig.RtFindOneAndUpdate = RefreshToken.findOneAndUpdate;

    await new Promise((resolve) => {
      server = http.createServer(app);
      server.listen(0, () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    Plan.find = orig.PlanFind;
    Plan.findOne = orig.PlanFindOne;
    Plan.findById = orig.PlanFindById;
    UserPlan.find = orig.UserPlanFind;
    UserPlan.findOne = orig.UserPlanFindOne;
    UserPlan.findById = orig.UserPlanFindById;
    UserPlan.findOneAndUpdate = orig.UserPlanFindOneAndUpdate;
    UserPlan.updateMany = orig.UserPlanUpdateMany;
    UserPlan.create = orig.UserPlanCreate;
    Wallet.findOne = orig.WalletFindOne;
    Wallet.create = orig.WalletCreate;
    Wallet.findOneAndUpdate = orig.WalletFindOneAndUpdate;
    Transaction.find = orig.TxFind;
    Transaction.findOne = orig.TxFindOne;
    Transaction.create = orig.TxCreate;
    Transaction.findByIdAndDelete = orig.TxDelete;
    DailyEarning.find = orig.DeFind;
    DailyEarning.findOne = orig.DeFindOne;
    DailyEarning.findOneAndUpdate = orig.DeFindOneAndUpdate;
    DailyEarning.create = orig.DeCreate;
    DailyEarning.countDocuments = orig.DeCount;
    AuditLog.create = orig.AuditCreate;
    User.findOne = orig.UserFindOne;
    User.findById = orig.UserFindById;
    RefreshToken.create = orig.RtCreate;
    RefreshToken.findOne = orig.RtFindOne;
    RefreshToken.findOneAndUpdate = orig.RtFindOneAndUpdate;

    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    userPlansStore = new Map();
    walletsStore = new Map();
    txsStore = new Map();
    dailyEarningsStore = new Map();
    auditLogsStore = [];
    plansStore = new Map();
    usersStore = new Map();
    refreshTokensStore = new Map();

    const makeSortableResult = (items) => {
      const p = Promise.resolve(items);
      return {
        then: p.then.bind(p),
        catch: p.catch.bind(p),
        sort: () => makeSortableResult(items),
        limit: (n) => makeSortableResult(items.slice(0, n)),
        select: () => makeSortableResult(items),
      };
    };

    Plan.find = (q = {}) => {
      const list = [...plansStore.values()].filter((pl) =>
        q.isActive !== undefined ? pl.isActive === q.isActive : true
      );
      return makeSortableResult(list);
    };
    Plan.findOne = async (q = {}) => {
      return [...plansStore.values()].find((pl) => {
        if (q._id && String(pl._id) !== String(q._id)) return false;
        if (q.isActive !== undefined && pl.isActive !== q.isActive) return false;
        return true;
      }) || null;
    };
    Plan.findById = async (id) => plansStore.get(String(id)) || null;

    UserPlan.find = (q = {}) => {
      const list = [...userPlansStore.values()].filter((up) => {
        if (q.user && String(up.user) !== String(q.user)) return false;
        if (q.status && up.status !== q.status) return false;
        if (q.endDate?.$gt && (!up.endDate || new Date(up.endDate) <= new Date(q.endDate.$gt))) return false;
        return true;
      });
      return makeSortableResult(list);
    };
    UserPlan.findOne = async (q = {}) => {
      return [...userPlansStore.values()].find((up) => {
        if (q.user && String(up.user) !== String(q.user)) return false;
        if (q.idempotencyKey && up.idempotencyKey !== q.idempotencyKey) return false;
        return true;
      }) || null;
    };
    UserPlan.findById = async (id) => userPlansStore.get(String(id)) || null;
    UserPlan.create = async (data) => {
      const item = Array.isArray(data) ? data[0] : data;
      for (const existing of userPlansStore.values()) {
        if (item.idempotencyKey && String(existing.user) === String(item.user) && existing.idempotencyKey === item.idempotencyKey) {
          const err = new Error('E11000 duplicate key');
          err.code = 11000;
          throw err;
        }
      }
      const doc = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...item };
      userPlansStore.set(String(doc._id), doc);
      return Array.isArray(data) ? [doc] : doc;
    };
    UserPlan.findOneAndUpdate = async (q = {}, update = {}) => {
      for (const up of userPlansStore.values()) {
        if (q._id && String(up._id) !== String(q._id)) continue;
        if (q.status && up.status !== q.status) continue;
        if (update.$set) Object.assign(up, update.$set);
        return up;
      }
      return null;
    };
    UserPlan.updateMany = async (q = {}, update = {}) => {
      let modifiedCount = 0;
      for (const up of userPlansStore.values()) {
        if (q.status && up.status !== q.status) continue;
        if (q.endDate?.$lte && (!up.endDate || new Date(up.endDate) > new Date(q.endDate.$lte))) continue;
        if (update.$set) Object.assign(up, update.$set);
        modifiedCount++;
      }
      return { modifiedCount };
    };

    Wallet.findOne = async (q = {}) => walletsStore.get(String(q.user)) || null;
    Wallet.create = async (data) => {
      const item = Array.isArray(data) ? data[0] : data;
      const doc = {
        _id: new mongoose.Types.ObjectId(),
        balance: 0,
        planIncome: 0,
        referralIncome: 0,
        totalWithdrawn: 0,
        processedOperations: [],
        ...item,
      };
      walletsStore.set(String(doc.user), doc);
      return doc;
    };
    Wallet.findOneAndUpdate = async (q = {}, update = {}) => {
      const w = walletsStore.get(String(q.user));
      if (!w) return null;
      if (q.balance?.$gte != null && w.balance < q.balance.$gte) return null;
      if (q.processedOperations?.$ne && (w.processedOperations || []).includes(q.processedOperations.$ne)) return null;
      if (q.processedOperations && typeof q.processedOperations === 'string' && !(w.processedOperations || []).includes(q.processedOperations)) return null;

      if (update.$inc) {
        if (update.$inc.balance != null) {
          w.balance = fromPaise(toPaise(w.balance) + toPaise(update.$inc.balance));
        }
        if (update.$inc.planIncome != null) {
          w.planIncome = fromPaise(toPaise(w.planIncome || 0) + toPaise(update.$inc.planIncome));
        }
      }
      if (update.$addToSet?.processedOperations) {
        w.processedOperations = w.processedOperations || [];
        if (!w.processedOperations.includes(update.$addToSet.processedOperations)) {
          w.processedOperations.push(update.$addToSet.processedOperations);
        }
      }
      if (update.$pull?.processedOperations) {
        w.processedOperations = (w.processedOperations || []).filter((op) => op !== update.$pull.processedOperations);
      }
      return { ...w };
    };

    Transaction.find = (q = {}) => {
      const list = [...txsStore.values()].filter((tx) => {
        if (q.user && String(tx.user) !== String(q.user)) return false;
        if (q.type && tx.type !== q.type) return false;
        if (q.status && tx.status !== q.status) return false;
        if (q.description?.$regex && !q.description.$regex.test(tx.description || '')) return false;
        return true;
      });
      return makeSortableResult(list);
    };
    Transaction.findOne = async (q = {}) => {
      return [...txsStore.values()].find((tx) => (q.reference ? tx.reference === q.reference : true)) || null;
    };
    Transaction.create = async (data) => {
      const item = Array.isArray(data) ? data[0] : data;
      if (item.reference) {
        for (const existing of txsStore.values()) {
          if (existing.reference === item.reference) {
            const err = new Error('E11000 duplicate key on transaction reference');
            err.code = 11000;
            throw err;
          }
        }
      }
      const doc = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...item };
      txsStore.set(String(doc._id), doc);
      return Array.isArray(data) ? [doc] : doc;
    };
    Transaction.findByIdAndDelete = async (id) => {
      txsStore.delete(String(id));
    };

    DailyEarning.find = (q = {}) => {
      const list = [...dailyEarningsStore.values()].filter((de) => {
        if (q.user && String(de.user) !== String(q.user)) return false;
        if (q.userPlan && String(de.userPlan) !== String(q.userPlan)) return false;
        if (q.status && de.status !== q.status) return false;
        return true;
      });
      return makeSortableResult(list);
    };
    DailyEarning.findOne = async (q = {}) => {
      return [...dailyEarningsStore.values()].find((de) => {
        if (q.userPlan && String(de.userPlan) !== String(q.userPlan)) return false;
        if (q.earningDate && de.earningDate !== q.earningDate) return false;
        return true;
      }) || null;
    };
    DailyEarning.countDocuments = async (q = {}) => {
      return [...dailyEarningsStore.values()].filter((de) => {
        if (q.userPlan && String(de.userPlan) !== String(q.userPlan)) return false;
        if (q.status && de.status !== q.status) return false;
        return true;
      }).length;
    };
    DailyEarning.create = async (data) => {
      const item = Array.isArray(data) ? data[0] : data;
      for (const existing of dailyEarningsStore.values()) {
        if (String(existing.userPlan) === String(item.userPlan) && existing.earningDate === item.earningDate) {
          const err = new Error('E11000 duplicate key error on { userPlan, earningDate }');
          err.code = 11000;
          throw err;
        }
      }
      const doc = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...item };
      dailyEarningsStore.set(String(doc._id), doc);
      return Array.isArray(data) ? [doc] : doc;
    };
    DailyEarning.findOneAndUpdate = async (q = {}, update = {}) => {
      for (const de of dailyEarningsStore.values()) {
        if (q._id && String(de._id) !== String(q._id)) continue;
        if (q.status) {
          if (typeof q.status === 'string' && de.status !== q.status) continue;
          if (q.status.$in && !q.status.$in.includes(de.status)) continue;
          if (q.status.$ne && de.status === q.status.$ne) continue;
        }
        if (update.$set) Object.assign(de, update.$set);
        if (update.$inc?.attempts) de.attempts = (de.attempts || 1) + update.$inc.attempts;
        return { ...de };
      }
      return null;
    };

    AuditLog.create = async (data) => {
      const item = Array.isArray(data) ? data[0] : data;
      const doc = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...item };
      auditLogsStore.push(doc);
      return Array.isArray(data) ? [doc] : doc;
    };

    User.findOne = (q = {}) => {
      const found = [...usersStore.values()].find((u) => {
        if (q.email && u.email !== q.email) return false;
        return true;
      }) || null;
      return {
        select: () => Promise.resolve(found),
        then: (res, rej) => Promise.resolve(found).then(res, rej),
      };
    };
    User.findById = (id) => {
      const found = usersStore.get(String(id)) || null;
      return {
        select: () => Promise.resolve(found),
        then: (res, rej) => Promise.resolve(found).then(res, rej),
      };
    };

    RefreshToken.create = async (data) => {
      const doc = { _id: new mongoose.Types.ObjectId(), ...data };
      refreshTokensStore.set(doc.tokenHash, doc);
      return doc;
    };
    RefreshToken.findOne = async (q = {}) => refreshTokensStore.get(q.tokenHash) || null;
    RefreshToken.findOneAndUpdate = async (q = {}, update = {}) => {
      const found = refreshTokensStore.get(q._id ? [...refreshTokensStore.values()].find((t) => String(t._id) === String(q._id))?.tokenHash : q.tokenHash);
      if (!found) return null;
      if (q.isRevoked !== undefined && found.isRevoked !== q.isRevoked) return null;
      if (update.$set) Object.assign(found, update.$set);
      return Object.assign(found, { save: async () => found });
    };
  });

  it('1. validates every approved plan calculation cleanly across server and client utilities', async () => {
    for (const plan of APPROVED_PLANS) {
      const serverMetrics = calculatePlanMetrics(plan.price, plan.durationDays, plan.dailyRoiRate);
      const clientMetrics = clientCalculatePlanMetrics(plan.price, plan.durationDays, plan.dailyRoiRate);

      assert.strictEqual(serverMetrics.dailyAmount, plan.expectedDaily, `${plan.name} dailyAmount`);
      assert.strictEqual(serverMetrics.dailyPercentage, plan.expectedPercent, `${plan.name} dailyPercentage`);
      assert.strictEqual(serverMetrics.illustrativeTotal, plan.expectedTotal, `${plan.name} total`);
      assert.deepStrictEqual(clientMetrics, serverMetrics, `${plan.name} client/server parity`);
    }

    // Zero or unset daily rate does NOT invent 3.33% or arbitrary yield
    const zeroRate = calculatePlanMetrics(300, 30, 0);
    assert.strictEqual(zeroRate.dailyPercentage, 0);
    assert.strictEqual(zeroRate.dailyAmount, 0);
    assert.strictEqual(zeroRate.illustrativeTotal, 0);
  });

  it('2 & 14. enforces decimal and integer-paise accuracy (no IEEE-754 drift)', () => {
    // 0.33/day over 5 days -> exactly 1.65 (not 1.6500000000000001)
    const calc33 = calculateDailyEarning(33, 0.01);
    assert.strictEqual(calc33.dailyAmountPaise, 33);
    assert.strictEqual(calc33.dailyAmount, 0.33);

    let sumPaise = 0;
    for (let day = 1; day <= 5; day++) {
      sumPaise += calc33.dailyAmountPaise;
    }
    assert.strictEqual(sumPaise, 165);
    assert.strictEqual(fromPaise(sumPaise), 1.65);

    // Classic float trap 0.10 + 0.20 === 0.30
    assert.strictEqual(fromPaise(toPaise(0.1) + toPaise(0.2)), 0.3);
  });

  it('3, 4, 5 & 9. accumulates 5-day ₹0.33 earnings accurately, prevents duplicates, and reconciles history/wallet/ledger', async () => {
    const userId = new mongoose.Types.ObjectId();
    const planId = new mongoose.Types.ObjectId();
    const subId = new mongoose.Types.ObjectId();

    usersStore.set(String(userId), {
      _id: userId,
      name: 'Earnings Tester',
      email: 'earnings@example.com',
      role: 'user',
      referralCode: 'TXMEARN1',
      isActive: true,
      createdAt: new Date('2026-11-01T00:00:00Z'),
    });
    walletsStore.set(String(userId), {
      _id: new mongoose.Types.ObjectId(),
      user: userId,
      balance: 0,
      planIncome: 0,
      referralIncome: 0,
      totalWithdrawn: 0,
      processedOperations: [],
    });

    const sub = {
      _id: subId,
      user: userId,
      plan: planId,
      planName: 'Precision Plan',
      price: 33,
      eligiblePrincipal: 33,
      durationDays: 30,
      dailyRoiRate: 0.01,
      dailyEarningAmount: 0.33,
      dailyEarningPaise: 33,
      status: 'active',
      startDate: new Date('2026-11-25T00:00:00+05:30'),
      endDate: new Date('2026-12-25T00:00:00+05:30'),
      createdAt: new Date('2026-11-25T00:00:00+05:30'),
    };
    userPlansStore.set(String(subId), sub);

    const days = [
      '2026-11-25',
      '2026-11-26',
      '2026-11-27',
      '2026-11-28',
      '2026-11-29',
    ];
    const refNow = new Date('2026-11-29T18:00:00+05:30');

    for (const d of days) {
      const res = await processDailyEarningForSubscription(sub, {
        earningDate: d,
        now: refNow,
        timeZone: 'Asia/Kolkata',
      });
      assert.strictEqual(res.status, 'posted');
      assert.strictEqual(res.amount, 0.33);
    }

    // Attempt duplicate processing on 2026-11-27
    const dupRes = await processDailyEarningForSubscription(sub, {
      earningDate: '2026-11-27',
      now: refNow,
      timeZone: 'Asia/Kolkata',
    });
    assert.strictEqual(dupRes.status, 'already_posted');
    assert.strictEqual(dupRes.isDuplicate, true);

    // Add non-POSTED statuses (PENDING, FAILED, REVERSED) to ensure they NEVER count toward Total Successfully Earned
    await DailyEarning.create({
      user: userId,
      userPlan: subId,
      plan: planId,
      planName: 'Precision Plan',
      earningDate: '2026-11-30',
      earningDayDate: new Date('2026-11-30T00:00:00Z'),
      eligiblePrincipal: 33,
      dailyRoiRate: 0.01,
      amount: 0.33,
      amountPaise: 33,
      transactionReference: `DAILY-EARN-${subId}-2026-11-30`,
      status: 'FAILED',
      failureReason: 'Simulated transient error',
    });
    await DailyEarning.create({
      user: userId,
      userPlan: subId,
      plan: planId,
      planName: 'Precision Plan',
      earningDate: '2026-12-01',
      earningDayDate: new Date('2026-12-01T00:00:00Z'),
      eligiblePrincipal: 33,
      dailyRoiRate: 0.01,
      amount: 0.33,
      amountPaise: 33,
      transactionReference: `DAILY-EARN-${subId}-2026-12-01`,
      status: 'REVERSED',
      reversalReason: 'Audit adjustment test',
    });

    // Wallet & Transaction consistency check (strictly 5 * 0.33 = 1.65)
    const wallet = walletsStore.get(String(userId));
    assert.strictEqual(wallet.balance, 1.65);
    assert.strictEqual(wallet.planIncome, 1.65);
    assert.strictEqual(wallet.processedOperations.length, 5);
    assert.strictEqual(txsStore.size, 5);
    assert.strictEqual(auditLogsStore.length, 5);

    // Dashboard check on Day 5 (chronological cumulative steps: 0.33, 0.66, 0.99, 1.32, 1.65)
    const dashboard = await getUserDashboard(userId);
    assert.strictEqual(dashboard.earnings.totalCumulativeEarnings, 1.65);
    assert.strictEqual(dashboard.earnings.dailyHistoryTotal, 1.65);
    assert.strictEqual(dashboard.dailyEarningsSummary.totalSuccessfullyEarned, 1.65);
    assert.strictEqual(dashboard.dailyEarningsSummary.totalPostedCount, 5);
    assert.strictEqual(dashboard.purchasedPlans[0].dailyEarning, 0.33);
    assert.strictEqual(dashboard.purchasedPlans[0].cumulativeEarning, 1.65);

    const postedRows = dashboard.dailyEarningsHistory
      .filter((h) => h.status === 'POSTED')
      .sort((a, b) => a.earningDate.localeCompare(b.earningDate));
    assert.deepStrictEqual(
      postedRows.map((r) => r.cumulativeEarning),
      [0.33, 0.66, 0.99, 1.32, 1.65]
    );
  });

  it('6 & 8b. stores subscription snapshot on purchase and never applies catalog rate changes retroactively', async () => {
    const userId = new mongoose.Types.ObjectId();
    const planId = new mongoose.Types.ObjectId();

    const planDoc = {
      _id: planId,
      name: 'Starter',
      price: 300,
      durationDays: 30,
      dailyRoiRate: 0.01,
      hashRate: '15 MH/s',
      features: ['24/7 Uptime'],
      isActive: true,
      save: async () => planDoc,
    };
    plansStore.set(String(planId), planDoc);
    walletsStore.set(String(userId), {
      _id: new mongoose.Types.ObjectId(),
      user: userId,
      balance: 500,
      planIncome: 0,
      referralIncome: 0,
      processedOperations: [],
    });

    const purchase = await purchasePlan(userId, planId, { idempotencyKey: 'snap-test-1' });
    assert.strictEqual(purchase.userPlan.eligiblePrincipal, 300);
    assert.strictEqual(purchase.userPlan.dailyEarningAmount, 3);
    assert.strictEqual(purchase.userPlan.dailyEarningPaise, 300);
    assert.strictEqual(purchase.userPlan.planTermSnapshot.dailyRoiRate, 0.01);

    // Admin later changes catalog plan rate from 1% to 5%
    await updatePlan(planId, { dailyRoiRate: 0.05 });
    assert.strictEqual(plansStore.get(String(planId)).dailyRoiRate, 0.05);

    // Old subscription still earns its locked snapshot rate (₹3.00/day, NOT ₹15.00/day)
    const sub = userPlansStore.get(String(purchase.userPlan._id));
    const todayStr = getBusinessDateString(new Date(), getConfiguredTimezone());
    const settleRes = await processDailyEarningForSubscription(sub, { earningDate: todayStr });
    assert.strictEqual(settleRes.status, 'posted');
    assert.strictEqual(settleRes.amount, 3);
  });

  it('7. rejects dates before subscription startDate and marks/skips expired subscriptions', async () => {
    const userId = new mongoose.Types.ObjectId();
    const activeSubId = new mongoose.Types.ObjectId();
    const expiredSubId = new mongoose.Types.ObjectId();

    walletsStore.set(String(userId), {
      _id: new mongoose.Types.ObjectId(),
      user: userId,
      balance: 100,
      planIncome: 0,
      processedOperations: [],
    });

    const activeSub = {
      _id: activeSubId,
      user: userId,
      plan: new mongoose.Types.ObjectId(),
      planName: 'Basic Plus',
      price: 500,
      durationDays: 30,
      dailyRoiRate: 0.012,
      status: 'active',
      startDate: new Date('2026-11-28T10:00:00+05:30'),
      endDate: new Date('2026-12-28T10:00:00+05:30'),
    };
    const expiredSub = {
      _id: expiredSubId,
      user: userId,
      plan: new mongoose.Types.ObjectId(),
      planName: 'Old Starter',
      price: 300,
      durationDays: 30,
      dailyRoiRate: 0.01,
      status: 'active',
      startDate: new Date('2026-10-01T10:00:00+05:30'),
      endDate: new Date('2026-10-31T10:00:00+05:30'),
    };
    userPlansStore.set(String(activeSubId), activeSub);
    userPlansStore.set(String(expiredSubId), expiredSub);

    const now = new Date('2026-11-30T12:00:00+05:30');

    // Attempt retroactive credit before 2026-11-28 startDate
    const retroRes = await processDailyEarningForSubscription(activeSub, {
      earningDate: '2026-11-27',
      now,
      timeZone: 'Asia/Kolkata',
    });
    assert.strictEqual(retroRes.status, 'skipped');
    assert.strictEqual(retroRes.reason, 'before_start_date');

    // Attempt credit on expired subscription
    const expRes = await processDailyEarningForSubscription(expiredSub, {
      earningDate: '2026-11-30',
      now,
      timeZone: 'Asia/Kolkata',
    });
    assert.strictEqual(expRes.status, 'skipped');
    assert.strictEqual(expRes.reason, 'subscription_expired');
    assert.strictEqual(userPlansStore.get(String(expiredSubId)).status, 'completed');
    assert.strictEqual(walletsStore.get(String(userId)).balance, 100);
  });

  it('8. handles failed earning transaction safely without wallet drift and supports controlled retry', async () => {
    const userId = new mongoose.Types.ObjectId();
    const subId = new mongoose.Types.ObjectId();

    walletsStore.set(String(userId), {
      _id: new mongoose.Types.ObjectId(),
      user: userId,
      balance: 200,
      planIncome: 0,
      processedOperations: [],
    });
    const sub = {
      _id: subId,
      user: userId,
      plan: new mongoose.Types.ObjectId(),
      planName: 'Professional',
      price: 1000,
      durationDays: 30,
      dailyRoiRate: 0.015,
      status: 'active',
      startDate: new Date('2026-11-28T00:00:00+05:30'),
      endDate: new Date('2026-12-28T00:00:00+05:30'),
    };
    userPlansStore.set(String(subId), sub);

    // Inject transient Transaction.create error
    const currentTxCreate = Transaction.create;
    Transaction.create = async () => {
      throw new Error('Simulated ledger write failure');
    };

    await assert.rejects(
      () =>
        processDailyEarningForSubscription(sub, {
          earningDate: '2026-11-29',
          now: new Date('2026-11-29T18:00:00+05:30'),
          timeZone: 'Asia/Kolkata',
        }),
      /Simulated ledger write failure/
    );

    // Wallet must be rolled back to 200 with opKey removed, and DailyEarning marked FAILED
    assert.strictEqual(walletsStore.get(String(userId)).balance, 200);
    assert.strictEqual(walletsStore.get(String(userId)).planIncome, 0);
    const failedRec = await DailyEarning.findOne({ userPlan: subId, earningDate: '2026-11-29' });
    assert.strictEqual(failedRec.status, 'FAILED');
    assert.match(failedRec.failureReason, /Simulated ledger write failure/);

    // Restore Transaction.create and retry cleanly
    Transaction.create = currentTxCreate;
    const retryRes = await processDailyEarningForSubscription(sub, {
      earningDate: '2026-11-29',
      now: new Date('2026-11-29T18:00:00+05:30'),
      timeZone: 'Asia/Kolkata',
    });
    assert.strictEqual(retryRes.status, 'posted');
    assert.strictEqual(retryRes.amount, 15);
    assert.strictEqual(walletsStore.get(String(userId)).balance, 215);
    assert.strictEqual(walletsStore.get(String(userId)).planIncome, 15);
  });

  it('9b. protects admin earnings endpoint (401/403) and verifies admin-only batch trigger', async () => {
    const userId = new mongoose.Types.ObjectId();
    const adminId = new mongoose.Types.ObjectId();
    const userToken = generateAccessToken({ id: userId, role: 'user' });
    const adminToken = generateAccessToken({ id: adminId, role: 'admin' });

    usersStore.set(String(userId), { _id: userId, role: 'user', name: 'Regular', email: 'u@example.com' });
    usersStore.set(String(adminId), { _id: adminId, role: 'admin', name: 'Admin', email: 'a@example.com' });

    const unauth = await fetch(`${baseUrl}/api/v1/admin/earnings/process`, { method: 'POST' });
    assert.strictEqual(unauth.status, 401);

    const forbidden = await fetch(`${baseUrl}/api/v1/admin/earnings/process`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.strictEqual(forbidden.status, 403);

    const adminRes = await fetch(`${baseUrl}/api/v1/admin/earnings/process`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ earningDate: '2026-11-30' }),
    });
    assert.strictEqual(adminRes.status, 200);
    const body = await adminRes.json();
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.data.earningDate, '2026-11-30');
  });

  it('10 & 11. verifies existing user login, session check, and active subscription/dashboard visibility', async () => {
    const existingUserId = new mongoose.Types.ObjectId();
    const existingSubId = new mongoose.Types.ObjectId();
    const passwordHash = await bcrypt.hash('ExistingPass#2026', 10);

    const existingUser = {
      _id: existingUserId,
      name: 'Existing Registered Investor',
      email: 'existing.investor@example.com',
      password: passwordHash,
      role: 'user',
      referralCode: 'TXMEXIST1',
      isActive: true,
      createdAt: new Date('2026-11-20T00:00:00Z'),
      matchPassword: (plain) => bcrypt.compare(plain, passwordHash),
    };
    usersStore.set(String(existingUserId), existingUser);
    walletsStore.set(String(existingUserId), {
      _id: new mongoose.Types.ObjectId(),
      user: existingUserId,
      balance: 400,
      planIncome: 3,
      referralIncome: 100,
      totalWithdrawn: 0,
      processedOperations: [],
    });
    userPlansStore.set(String(existingSubId), {
      _id: existingSubId,
      user: existingUserId,
      plan: new mongoose.Types.ObjectId(),
      planName: 'Starter',
      price: 300,
      durationDays: 30,
      dailyRoiRate: 0.01,
      hashRate: '15 MH/s',
      status: 'active',
      startDate: new Date('2026-11-20T00:00:00Z'),
      endDate: new Date(Date.now() + 20 * 86400000),
      createdAt: new Date('2026-11-20T00:00:00Z'),
    });

    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'existing.investor@example.com',
        password: 'ExistingPass#2026',
      }),
    });
    assert.strictEqual(loginRes.status, 200);
    const loginBody = await loginRes.json();
    assert.strictEqual(loginBody.success, true);
    assert.ok(loginBody.data.accessToken);
    const token = loginBody.data.accessToken;

    // Session persistence check (/auth/me)
    const meRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.strictEqual(meRes.status, 200);
    const meBody = await meRes.json();
    assert.strictEqual(String(meBody.data.user._id), String(existingUserId));

    // Existing subscriptions visibility (/plans/my/active)
    const activeRes = await fetch(`${baseUrl}/api/v1/plans/my/active`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.strictEqual(activeRes.status, 200);
    const activeBody = await activeRes.json();
    assert.strictEqual(activeBody.count, 1);
    assert.strictEqual(activeBody.userPlans[0].planName, 'Starter');
    assert.strictEqual(activeBody.userPlans[0].dailyEarningAmount, 3);

    // Consolidated dashboard refresh on re-login
    const dashRes = await fetch(`${baseUrl}/api/v1/dashboard`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.strictEqual(dashRes.status, 200);
    const dashBody = await dashRes.json();
    assert.strictEqual(dashBody.data.wallet.balance, 400);
    assert.strictEqual(dashBody.data.activePlans.count, 1);
    assert.strictEqual(dashBody.data.purchasedPlans[0].dailyEarning, 3);

    // Wallet endpoint access remains intact
    const walletRes = await fetch(`${baseUrl}/api/v1/wallet`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.strictEqual(walletRes.status, 200);
    const walletBody = await walletRes.json();
    assert.strictEqual(walletBody.wallet.balance, 400);
  });

  it('12. runs batch daily settlement across active subscriptions while skipping inactive/cancelled ones', async () => {
    const userA = new mongoose.Types.ObjectId();
    const userB = new mongoose.Types.ObjectId();

    walletsStore.set(String(userA), {
      _id: new mongoose.Types.ObjectId(),
      user: userA,
      balance: 100,
      planIncome: 0,
      processedOperations: [],
    });
    walletsStore.set(String(userB), {
      _id: new mongoose.Types.ObjectId(),
      user: userB,
      balance: 50,
      planIncome: 0,
      processedOperations: [],
    });

    const subA = new mongoose.Types.ObjectId();
    const subB = new mongoose.Types.ObjectId();
    userPlansStore.set(String(subA), {
      _id: subA,
      user: userA,
      plan: new mongoose.Types.ObjectId(),
      planName: 'Starter',
      price: 300,
      durationDays: 30,
      dailyRoiRate: 0.01,
      status: 'active',
      startDate: new Date('2026-11-20T00:00:00+05:30'),
      endDate: new Date('2026-12-20T00:00:00+05:30'),
    });
    userPlansStore.set(String(subB), {
      _id: subB,
      user: userB,
      plan: new mongoose.Types.ObjectId(),
      planName: 'Premium',
      price: 5000,
      durationDays: 30,
      dailyRoiRate: 0.02,
      status: 'cancelled',
      startDate: new Date('2026-11-20T00:00:00+05:30'),
      endDate: new Date('2026-12-20T00:00:00+05:30'),
    });

    const batch = await runDailyEarningsBatch({
      earningDate: '2026-11-29',
      now: new Date('2026-11-29T20:00:00+05:30'),
      timeZone: 'Asia/Kolkata',
    });
    assert.strictEqual(batch.posted, 1);
    assert.strictEqual(walletsStore.get(String(userA)).balance, 103);
    assert.strictEqual(walletsStore.get(String(userB)).balance, 50);

    // Second batch run on the same day is strictly idempotent
    const batch2 = await runDailyEarningsBatch({
      earningDate: '2026-11-29',
      now: new Date('2026-11-29T21:00:00+05:30'),
      timeZone: 'Asia/Kolkata',
    });
    assert.strictEqual(batch2.posted, 0);
    assert.strictEqual(batch2.alreadyPosted, 1);
    assert.strictEqual(walletsStore.get(String(userA)).balance, 103);
  });

  it('13. verifies frontend Dashboard and Plan components render backend-driven fields without fake earnings synthesis', () => {
    const dashboardSrc = fs.readFileSync(
      path.resolve(process.cwd(), '../client/src/pages/Dashboard/index.jsx'),
      'utf8'
    );
    const planCardSrc = fs.readFileSync(
      path.resolve(process.cwd(), '../client/src/pages/Plans/PlanCard.jsx'),
      'utf8'
    );
    const detailsModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), '../client/src/pages/Plans/PlanDetailsModal.jsx'),
      'utf8'
    );

    // Dashboard must NOT contain fake elapsedDays client synthesis
    assert.ok(!dashboardSrc.includes('elapsedDays * dailyEarning'));
    assert.ok(!dashboardSrc.includes('YLD-'));
    // Must render required dashboard metrics and POSTED footer total
    assert.ok(dashboardSrc.includes("Today's Earnings"));
    assert.ok(dashboardSrc.includes('Total Cumulative Earnings'));
    assert.ok(dashboardSrc.includes('Total Settled Earnings'));
    assert.ok(dashboardSrc.includes('Active Subscriptions'));
    assert.ok(dashboardSrc.includes('Total Successfully Earned'));

    // Plan components must pass plan.dailyRoiRate into calculatePlanMetrics and include disclosure
    assert.ok(planCardSrc.includes('plan.dailyRoiRate'));
    assert.ok(planCardSrc.includes('PLAN_RISK_DISCLOSURE'));
    assert.ok(detailsModalSrc.includes('plan.dailyRoiRate'));
    assert.ok(detailsModalSrc.includes('PLAN_RISK_DISCLOSURE'));

    // Dashboard stability: no wallet:updated listener loop and non-destructive background refresh
    assert.ok(!dashboardSrc.includes("window.addEventListener('wallet:updated'"));
    assert.ok(dashboardSrc.includes('refreshWarning'));
    assert.ok(dashboardSrc.includes('inFlightRef'));
    assert.ok(dashboardSrc.includes('hasLoadedOnceRef'));
  });

  it('15. reconciles 11 elapsed days (20 Nov -> 1 Dec) without double-crediting already-posted days and matches Active Subscriptions with Dashboard', async () => {
    const userId = new mongoose.Types.ObjectId();
    const subId = new mongoose.Types.ObjectId();
    const secondSubId = new mongoose.Types.ObjectId();
    const token = generateAccessToken({ id: userId, role: 'user' });

    usersStore.set(String(userId), {
      _id: userId,
      name: 'Nikku Test',
      email: 'nikku.reconcile@example.com',
      role: 'user',
      referralCode: 'TXMREC11',
      isActive: true,
    });
    walletsStore.set(String(userId), {
      _id: new mongoose.Types.ObjectId(),
      user: userId,
      balance: 3, // Day 11 (2026-12-01) already credited
      planIncome: 3,
      referralIncome: 0,
      totalWithdrawn: 0,
      processedOperations: [`DAILY_EARN:${subId}:2026-12-01`],
    });

    const sub = {
      _id: subId,
      user: userId,
      plan: new mongoose.Types.ObjectId(),
      planName: 'Starter Plan',
      price: 300,
      durationDays: 30,
      dailyRoiRate: 0.01,
      status: 'active',
      startDate: new Date('2026-11-20T06:10:36.559Z'),
      endDate: new Date('2026-12-20T06:10:36.559Z'),
      createdAt: new Date('2026-11-20T06:10:36.609Z'),
    };
    const sub2 = {
      _id: secondSubId,
      user: userId,
      plan: new mongoose.Types.ObjectId(),
      planName: 'Basic Plus',
      price: 500,
      durationDays: 30,
      dailyRoiRate: 0.012,
      status: 'active',
      startDate: new Date('2026-11-29T06:10:36.559Z'),
      endDate: new Date('2026-12-29T06:10:36.559Z'),
      createdAt: new Date('2026-11-29T06:10:36.559Z'),
    };
    userPlansStore.set(String(subId), sub);
    userPlansStore.set(String(secondSubId), sub2);

    // Pre-existing posted earning for 2026-12-01
    await DailyEarning.create({
      user: userId,
      userPlan: subId,
      plan: sub.plan,
      planName: 'Starter Plan',
      earningDate: '2026-12-01',
      earningDayDate: new Date('2026-12-01T00:00:00Z'),
      eligiblePrincipal: 300,
      dailyRoiRate: 0.01,
      amount: 3,
      amountPaise: 300,
      transactionReference: `DAILY-EARN-${subId}-2026-12-01`,
      status: 'POSTED',
      postedAt: new Date('2026-12-01T16:52:00Z'),
    });

    const refNow = new Date('2026-12-01T17:15:00Z');
    const cycles = getEligibleMaturedDatesForSubscription(sub, refNow, 'Asia/Kolkata');
    assert.strictEqual(cycles.length, 11);
    assert.strictEqual(cycles[0].earningDate, '2026-11-21');
    assert.strictEqual(cycles[10].earningDate, '2026-12-01');

    // Reconcile both subscriptions idempotently (sub: 10 missing days = 30; sub2: 2 matured days 11-30 & 12-01 = 12)
    const rec1 = await reconcileSubscriptionMissedEarnings(sub, { now: refNow, timeZone: 'Asia/Kolkata' });
    assert.strictEqual(rec1.postedCount, 10);
    assert.strictEqual(rec1.alreadyPostedCount, 1);

    const rec1Dup = await reconcileSubscriptionMissedEarnings(sub, { now: refNow, timeZone: 'Asia/Kolkata' });
    assert.strictEqual(rec1Dup.postedCount, 0);
    assert.strictEqual(rec1Dup.alreadyPostedCount, 11);

    const rec2 = await reconcileSubscriptionMissedEarnings(sub2, { now: refNow, timeZone: 'Asia/Kolkata' });
    assert.strictEqual(rec2.postedCount, 2);

    // Wallet synchronized across both active subscriptions: 33 + 12 = 45
    assert.strictEqual(walletsStore.get(String(userId)).balance, 45);
    assert.strictEqual(walletsStore.get(String(userId)).planIncome, 45);

    // Dashboard Purchased Plan Details and GET /api/v1/plans/my/active MUST match identically
    const [dashRes, activeRes] = await Promise.all([
      fetch(`${baseUrl}/api/v1/dashboard`, { headers: { Authorization: `Bearer ${token}` } }),
      fetch(`${baseUrl}/api/v1/plans/my/active`, { headers: { Authorization: `Bearer ${token}` } }),
    ]);
    assert.strictEqual(dashRes.status, 200);
    assert.strictEqual(activeRes.status, 200);

    const dashBody = await dashRes.json();
    const activeBody = await activeRes.json();

    const starterInDash = dashBody.data.purchasedPlans.find((p) => String(p.id) === String(subId));
    const starterInActive = activeBody.userPlans.find((p) => String(p._id) === String(subId));
    assert.strictEqual(starterInDash.cumulativeEarning, 33);
    assert.strictEqual(starterInActive.cumulativeEarning, 33);
    assert.strictEqual(dashBody.data.dailyEarningsSummary.totalSuccessfullyEarned, 45);
    assert.strictEqual(dashBody.data.earnings.totalCumulativeEarnings, 45);
    assert.strictEqual(dashBody.data.wallet.balance, 45);
  });

  it('16. isolates referral rewards from Daily Earnings History while preserving total settled earnings', async () => {
    const userId = new mongoose.Types.ObjectId();
    usersStore.set(String(userId), {
      _id: userId,
      name: 'Referral Only User',
      email: 'refonly@example.com',
      role: 'user',
      referralCode: 'TXMREFONLY',
      isActive: true,
    });
    walletsStore.set(String(userId), {
      _id: new mongoose.Types.ObjectId(),
      user: userId,
      balance: 100,
      planIncome: 0,
      referralIncome: 100,
      totalWithdrawn: 0,
      processedOperations: ['REF-REW-dummy'],
    });
    await Transaction.create({
      user: userId,
      wallet: walletsStore.get(String(userId))._id,
      type: 'credit',
      amount: 100,
      description: 'Referral Reward (₹100) - First Plan Purchase',
      status: 'completed',
      reference: 'REF-REW-dummy',
      balanceBefore: 0,
      balanceAfter: 100,
    });

    const dash = await getUserDashboard(userId);
    assert.strictEqual(dash.dailyEarningsHistory.length, 0);
    assert.strictEqual(dash.dailyEarningsSummary.totalSuccessfullyEarned, 0);
    assert.strictEqual(dash.earnings.totalSuccessfullySettledEarnings, 100);
  });
});
