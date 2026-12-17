import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Payment } from '../src/models/Payment.js';
import { Plan } from '../src/models/Plan.js';
import { ReferralReward } from '../src/models/ReferralReward.js';
import { Transaction } from '../src/models/Transaction.js';
import { User } from '../src/models/User.js';
import { Wallet } from '../src/models/Wallet.js';
import { processReferralRewardForPlanPurchase } from '../src/services/referralService.js';

describe('Elite referral reward isolation regression', () => {
  let replSet;
  let referrer;
  let referredUser;
  let referrerWallet;
  let referredWallet;
  let elitePlan;

  before(async () => {
    assert.strictEqual(process.env.MONGODB_URI, undefined);
    replSet = await MongoMemoryReplSet.create({
      replSet: { count: 1, dbName: 'elite_referral_reward_test' },
    });

    const uri = replSet.getUri();
    const hostname = new URL(uri).hostname;
    assert.ok(['127.0.0.1', 'localhost'].includes(hostname));
    await mongoose.connect(uri);

    await Promise.all([
      Payment.init(),
      Plan.init(),
      ReferralReward.init(),
      Transaction.init(),
      User.init(),
      Wallet.init(),
    ]);
  });

  after(async () => {
    await mongoose.disconnect();
    if (replSet) {
      await replSet.stop();
    }
  });

  beforeEach(async () => {
    await Promise.all([
      Payment.deleteMany({}),
      Plan.deleteMany({}),
      ReferralReward.deleteMany({}),
      Transaction.deleteMany({}),
      User.deleteMany({}),
      Wallet.deleteMany({}),
    ]);

    referrer = await User.create({
      name: 'Elite Referrer',
      email: 'elite-referrer@example.test',
      password: 'TestPassword123!',
    });
    referredUser = await User.create({
      name: 'Elite Buyer',
      email: 'elite-buyer@example.test',
      password: 'TestPassword123!',
      referredBy: referrer._id,
      referralRewardStatus: 'PENDING',
    });
    referrerWallet = await Wallet.create({
      user: referrer._id,
      balance: 250,
      referralIncome: 0,
      isTest: true,
      environment: 'test',
    });
    referredWallet = await Wallet.create({
      user: referredUser._id,
      balance: 75,
      isTest: true,
      environment: 'test',
    });
    elitePlan = await Plan.create({
      name: 'Elite Plan',
      price: 10000,
      durationDays: 30,
    });
  });

  it('credits exactly ₹1,000 to the referrer once and creates one completed ledger transaction across repeated deliveries', async () => {
    const payment = await Payment.create({
      user: referredUser._id,
      plan: elitePlan._id,
      orderId: 'test_elite_order',
      paymentId: 'test_elite_payment',
      amount: 10000,
      amountInPaise: 1000000,
      status: 'captured',
      isTest: true,
      gatewayMode: 'test',
      environment: 'test',
    });

    const verificationResult = await processReferralRewardForPlanPurchase({ payment });
    const duplicateVerificationResult = await processReferralRewardForPlanPurchase({ payment });
    const webhookReplayResult = await processReferralRewardForPlanPurchase({ payment });

    assert.strictEqual(verificationResult.rewardAmount, 1000);
    assert.strictEqual(verificationResult.status, 'CREDITED');
    assert.strictEqual(duplicateVerificationResult.isAlreadyProcessed, true);
    assert.strictEqual(webhookReplayResult.isAlreadyProcessed, true);

    const [updatedReferrerWallet, updatedReferredWallet, rewards, transactions] =
      await Promise.all([
        Wallet.findById(referrerWallet._id),
        Wallet.findById(referredWallet._id),
        ReferralReward.find({}),
        Transaction.find({}),
      ]);

    assert.strictEqual(updatedReferrerWallet.balance, 1250);
    assert.strictEqual(updatedReferrerWallet.referralIncome, 1000);
    assert.strictEqual(updatedReferredWallet.balance, 75);
    assert.strictEqual(rewards.length, 1);
    assert.strictEqual(rewards[0].referrer.toString(), referrer._id.toString());
    assert.strictEqual(rewards[0].referredUser.toString(), referredUser._id.toString());
    assert.strictEqual(rewards[0].rewardAmount, 1000);
    assert.strictEqual(transactions.length, 1);
    assert.strictEqual(transactions[0].user.toString(), referrer._id.toString());
    assert.strictEqual(transactions[0].amount, 1000);
    assert.strictEqual(transactions[0].status, 'completed');
    assert.strictEqual(transactions[0].reference, `REF-REW-${referredUser._id}`);
  });

  it('does not reward unverified, failed, cancelled, or refunded payments', async () => {
    const paymentId = new mongoose.Types.ObjectId();
    for (const status of ['created', 'authorized', 'failed', 'cancelled', 'refunded']) {
      const result = await processReferralRewardForPlanPurchase({
        payment: {
          _id: paymentId,
          user: referredUser._id,
          plan: elitePlan._id,
          amount: 10000,
          status,
        },
      });
      assert.strictEqual(result, null, `Expected ${status} payment to earn no reward`);
    }

    assert.strictEqual((await Wallet.findById(referrerWallet._id)).balance, 250);
    assert.strictEqual(await ReferralReward.countDocuments({}), 0);
    assert.strictEqual(await Transaction.countDocuments({}), 0);
  });

  it('does not automatically credit an existing captured historical payment record', async () => {
    await Payment.create({
      user: referredUser._id,
      plan: elitePlan._id,
      orderId: 'historical_elite_order',
      paymentId: 'historical_elite_payment',
      amount: 10000,
      amountInPaise: 1000000,
      status: 'captured',
      userPlan: new mongoose.Types.ObjectId(),
      isTest: true,
      gatewayMode: 'test',
      environment: 'test',
    });

    assert.strictEqual((await Wallet.findById(referrerWallet._id)).balance, 250);
    assert.strictEqual(await ReferralReward.countDocuments({}), 0);
    assert.strictEqual(await Transaction.countDocuments({}), 0);
  });
});
