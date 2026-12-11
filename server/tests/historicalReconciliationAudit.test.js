import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { auditHistoricalDatabase } from '../scripts/historicalReconciliationAudit.js';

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

describe('Historical Payment Reconciliation Audit (Strictly Read-Only)', () => {
  it('detects all 10 historical reconciliation anomaly categories without mutating any document', async () => {
    const mongod = await MongoMemoryServer.create({
      instance: { dbName: 'minetrades_restore_verify_test' },
      ...BINARY_OPT,
    });
    const conn = await mongoose.createConnection(mongod.getUri(), {
      autoIndex: false,
      autoCreate: false,
    }).asPromise();

    try {
      const db = conn.db;
      const liveUserId = new mongoose.Types.ObjectId();
      const orphanUserId = new mongoose.Types.ObjectId();
      const liveWalletId = new mongoose.Types.ObjectId();
      const orphanWalletId = new mongoose.Types.ObjectId();
      const planId = new mongoose.Types.ObjectId();
      const activeRefundedPlanId = new mongoose.Types.ObjectId();
      const missingUserPlanId = new mongoose.Types.ObjectId();

      await db.collection('users').insertOne({
        _id: liveUserId,
        name: 'Audit Test User',
        email: 'audittest@example.com',
        role: 'user',
      });

      await db.collection('plans').insertOne({
        _id: planId,
        name: 'Starter Plan',
        price: 300,
        durationDays: 30,
        dailyRoiRate: 1300 / 30000,
      });

      // Wallet 1: Live wallet whose stored balance (250) mismatches ledger net (100)
      // Wallet 2: Orphaned wallet whose user does not exist
      await db.collection('wallets').insertMany([
        {
          _id: liveWalletId,
          user: liveUserId,
          balance: 250,
          totalWithdrawn: 999,
          processedOperations: ['DEP-UNPAID-1'],
          isTest: false,
          environment: 'production',
        },
        {
          _id: orphanWalletId,
          user: orphanUserId,
          balance: 0,
          totalWithdrawn: 0,
          isTest: false,
          environment: 'production',
        },
      ]);

      // Deposits:
      // 1) Completed Razorpay deposit missing paymentId (unpaid order_unpaid_001 at gateway)
      // 2) Test-mode completed deposit mixed into production wallet + duplicate paymentId with Payments
      await db.collection('deposits').insertMany([
        {
          _id: new mongoose.Types.ObjectId(),
          user: liveUserId,
          wallet: liveWalletId,
          depositReference: 'DEP-UNPAID-1',
          orderId: 'order_unpaid_001',
          provider: 'razorpay',
          amount: 100,
          currency: 'INR',
          status: 'completed',
          isTest: false,
        },
        {
          _id: new mongoose.Types.ObjectId(),
          user: liveUserId,
          wallet: liveWalletId,
          depositReference: 'DEP-DUP-TEST-1',
          orderId: 'order_dup_001',
          paymentId: 'pay_shared_collision_01',
          provider: 'razorpay',
          amount: 100,
          currency: 'INR',
          status: 'completed',
          isTest: true,
          gatewayMode: 'test',
        },
      ]);

      // Payments:
      // 1) Captured payment with duplicate paymentId & missing UserPlan document
      // 2) Refunded payment still pointing to an active UserPlan
      await db.collection('payments').insertMany([
        {
          _id: new mongoose.Types.ObjectId(),
          user: liveUserId,
          plan: planId,
          gateway: 'razorpay',
          orderId: 'order_pay_missing_plan',
          paymentId: 'pay_shared_collision_01',
          amount: 300,
          amountInPaise: 30000,
          currency: 'INR',
          status: 'captured',
          userPlan: missingUserPlanId,
          isTest: false,
          gatewayMode: 'live',
          environment: 'production',
        },
        {
          _id: new mongoose.Types.ObjectId(),
          user: liveUserId,
          plan: planId,
          gateway: 'razorpay',
          orderId: 'order_pay_refunded',
          paymentId: 'pay_refunded_active_01',
          amount: 300,
          amountInPaise: 30000,
          currency: 'INR',
          status: 'refunded',
          userPlan: activeRefundedPlanId,
          isTest: false,
          gatewayMode: 'live',
          environment: 'production',
        },
      ]);

      await db.collection('userplans').insertOne({
        _id: activeRefundedPlanId,
        user: liveUserId,
        plan: planId,
        planName: 'Starter Plan',
        price: 300,
        durationDays: 30,
        status: 'active',
        startDate: new Date(),
        endDate: new Date(Date.now() + 86400000 * 30),
      });

      // Transactions: duplicate reference + empty string reference + balance gap
      await db.collection('transactions').insertMany([
        {
          _id: new mongoose.Types.ObjectId(),
          user: liveUserId,
          wallet: liveWalletId,
          type: 'credit',
          amount: 100,
          status: 'completed',
          reference: 'DEP-DUP-REF',
          balanceBefore: 0,
          balanceAfter: 100,
          createdAt: new Date('2026-12-01T00:00:00Z'),
        },
        {
          _id: new mongoose.Types.ObjectId(),
          user: liveUserId,
          wallet: liveWalletId,
          type: 'credit',
          amount: 50,
          status: 'completed',
          reference: 'DEP-DUP-REF',
          balanceBefore: 100,
          balanceAfter: 150,
          createdAt: new Date('2026-12-02T00:00:00Z'),
        },
        {
          _id: new mongoose.Types.ObjectId(),
          user: liveUserId,
          wallet: liveWalletId,
          type: 'debit',
          amount: 50,
          status: 'completed',
          reference: '',
          balanceBefore: 200, // discontinuous vs 150!
          balanceAfter: 150,
          createdAt: new Date('2026-12-03T00:00:00Z'),
        },
      ]);

      // Completed withdrawal missing UTR & payout verification evidence
      await db.collection('withdrawals').insertOne({
        _id: new mongoose.Types.ObjectId(),
        user: liveUserId,
        wallet: liveWalletId,
        withdrawalReference: 'WTH-UNVERIFIED-1',
        amount: 200,
        status: 'COMPLETED',
        isTest: false,
      });

      // Mock read-only Razorpay client
      const readOnlyRazorpay = {
        orders: {
          fetch: async (orderId) =>
            orderId === 'order_unpaid_001'
              ? { id: orderId, status: 'created', attempts: 0 }
              : { id: orderId, status: 'paid', attempts: 1 },
          fetchPayments: async (orderId) =>
            orderId === 'order_unpaid_001'
              ? { items: [] }
              : {
                  items: [
                    {
                      id: orderId === 'order_pay_refunded' ? 'pay_refunded_active_01' : 'pay_shared_collision_01',
                      order_id: orderId,
                      status: orderId === 'order_pay_refunded' ? 'refunded' : 'captured',
                      captured: true,
                      amount: 30000,
                      currency: 'INR',
                      amount_refunded: orderId === 'order_pay_refunded' ? 30000 : 0,
                    },
                  ],
                },
        },
        payments: {
          fetch: async (pid) => ({
            id: pid,
            order_id: pid === 'pay_refunded_active_01' ? 'order_pay_refunded' : 'order_pay_missing_plan',
            status: pid === 'pay_refunded_active_01' ? 'refunded' : 'captured',
            captured: true,
            amount: 30000,
            currency: 'INR',
            amount_refunded: pid === 'pay_refunded_active_01' ? 30000 : 0,
          }),
        },
      };

      const countsBefore = {
        deposits: await db.collection('deposits').countDocuments(),
        payments: await db.collection('payments').countDocuments(),
        transactions: await db.collection('transactions').countDocuments(),
        wallets: await db.collection('wallets').countDocuments(),
        withdrawals: await db.collection('withdrawals').countDocuments(),
        userPlans: await db.collection('userplans').countDocuments(),
        claims: await db.collection('gatewaypaymentclaims').countDocuments(),
      };

      const report = await auditHistoricalDatabase({ db, razorpay: readOnlyRazorpay });

      assert.strictEqual(report.readOnly, true);
      assert.strictEqual(report.gatewayCrossCheckEnabled, true);

      // 1. Completed Razorpay deposit missing paymentId confirmed unpaid at gateway
      assert.strictEqual(report.summaryCounts.completedRazorpayDepositsMissingPaymentId, 1);
      assert.strictEqual(
        report.findings.completedRazorpayDepositsMissingPaymentId[0].gatewayEvidence.classification,
        'CONFIRMED_UNPAID_AT_GATEWAY'
      );

      // 2. Captured payment missing linked UserPlan
      assert.strictEqual(report.summaryCounts.capturedPaymentsMissingActivation, 1);
      assert.strictEqual(
        report.findings.capturedPaymentsMissingActivation[0].userPlanExists,
        false
      );

      // 3. Cross-collection duplicate paymentId detected
      assert.strictEqual(report.summaryCounts.duplicatePaymentIds, 1);
      assert.strictEqual(report.findings.duplicatePaymentIds[0].isCrossCollectionCollision, true);

      // 4. Duplicate reference, empty reference, and chronological gap detected
      assert.strictEqual(report.summaryCounts.duplicateLedgerReferences, 1);
      assert.strictEqual(report.summaryCounts.blankOrNullLedgerReferences, 1);
      assert.ok(report.summaryCounts.arithmeticOrChainInconsistencies >= 1);

      // 5. Wallet balance vs ledger mismatch detected (250 vs 100)
      assert.strictEqual(report.summaryCounts.walletLedgerMismatches, 1);
      assert.strictEqual(report.findings.walletLedgerMismatches[0].discrepancyAmount, 150);

      // 6. Missing GatewayPaymentClaim records flagged (1 deposit + 2 payments, including collision marker)
      assert.strictEqual(report.summaryCounts.missingGatewayPaymentClaims, 3);
      assert.strictEqual(
        report.findings.missingGatewayPaymentClaims.filter((c) => c.hasCollision).length,
        2
      );

      // 7. Refunded payment with still-active UserPlan flagged
      assert.strictEqual(report.summaryCounts.refundedPaymentsAudit, 1);
      assert.strictEqual(report.findings.refundedPaymentsAudit[0].hasUnadjustedActivePlan, true);

      // 8. Test-mode deposit mixed with production wallet detected
      assert.ok(report.summaryCounts.mixedEnvironmentFindings >= 1);

      // 9. Orphaned wallet detected
      assert.strictEqual(report.summaryCounts.orphanedWallets, 1);
      assert.strictEqual(
        report.findings.orphanedWallets[0].missingUserId,
        String(orphanUserId)
      );

      // 10. Unverified completed withdrawal & totalWithdrawn mismatch detected
      assert.ok(report.summaryCounts.inconsistentWithdrawals >= 2);

      // Strictly read-only proof: zero records added, removed, or modified
      assert.deepStrictEqual(
        {
          deposits: await db.collection('deposits').countDocuments(),
          payments: await db.collection('payments').countDocuments(),
          transactions: await db.collection('transactions').countDocuments(),
          wallets: await db.collection('wallets').countDocuments(),
          withdrawals: await db.collection('withdrawals').countDocuments(),
          userPlans: await db.collection('userplans').countDocuments(),
          claims: await db.collection('gatewaypaymentclaims').countDocuments(),
        },
        countsBefore
      );
      assert.strictEqual((await db.collection('wallets').findOne({ _id: liveWalletId })).balance, 250);
    } finally {
      await conn.close();
      await mongod.stop();
    }
  });
});
