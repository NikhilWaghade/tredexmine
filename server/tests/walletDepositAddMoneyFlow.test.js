import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

import app from '../src/app.js';
import {
  verifyRequiredIntegrityIndexes,
  isIntegrityIndexesReady,
  resetIntegrityIndexStatus,
} from '../src/config/db.js';
import { planOrApplyIndexMigration } from '../scripts/verifyAndMigrateIndexes.js';
import { setRazorpayInstance } from '../src/config/razorpay.js';
import { generateAuthTokens } from '../src/utils/tokenService.js';
import {
  getPaymentConfig,
  createPaymentOrder,
  verifyPayment,
} from '../src/services/paymentService.js';
import {
  createDepositIntent,
  verifyDeposit,
} from '../src/services/walletService.js';
import { purchasePlan } from '../src/services/planService.js';
import User from '../src/models/User.js';
import Wallet from '../src/models/Wallet.js';
import Plan from '../src/models/Plan.js';
import Deposit from '../src/models/Deposit.js';
import Payment from '../src/models/Payment.js';
import UserPlan from '../src/models/UserPlan.js';
import Transaction from '../src/models/Transaction.js';
import ReferralReward from '../src/models/ReferralReward.js';
import WebhookEvent from '../src/models/WebhookEvent.js';
import Withdrawal from '../src/models/Withdrawal.js';
import DailyEarning from '../src/models/DailyEarning.js';
import { GatewayPaymentClaim } from '../src/models/GatewayPaymentClaim.js';

import {
  calculateWalletTopUpRequirement,
  resolveAvailabilityNotice,
  deriveCheckoutAvailability,
  deriveDepositGatewayUiState,
} from '../../client/src/utils/planCalculations.js';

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

const ORIG_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  APP_ENV: process.env.APP_ENV,
  FINANCIAL_OPERATIONS_ENABLED: process.env.FINANCIAL_OPERATIONS_ENABLED,
  RAZORPAY_TEST_MODE_ALLOWED: process.env.RAZORPAY_TEST_MODE_ALLOWED,
  RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
  RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
  JWT_SECRET: process.env.JWT_SECRET,
  JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
  ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
  MONGODB_URI: process.env.MONGODB_URI,
};

const restoreEnv = () => {
  for (const [k, v] of Object.entries(ORIG_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setRazorpayInstance(null);
  resetIntegrityIndexStatus();
};

const signRazorpayPayload = (orderId, paymentId, secret) =>
  crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');

describe('Wallet Deposit Gateway, Add Money Shortfall & Independent Checkout States', () => {
  after(() => {
    restoreEnv();
  });

  beforeEach(() => {
    setRazorpayInstance(null);
  });

  it('1. Computes integer-paise shortfall for ₹0, ₹57, ₹450 (below ₹100 min), and ≥₹500 wallets cleanly', () => {
    // ₹0 wallet + ₹500 plan
    const zeroCase = calculateWalletTopUpRequirement(500, 0);
    assert.strictEqual(zeroCase.planPricePaise, 50000);
    assert.strictEqual(zeroCase.availableWalletBalancePaise, 0);
    assert.strictEqual(zeroCase.requiredAmountPaise, 50000);
    assert.strictEqual(zeroCase.requiredAmount, 500);
    assert.strictEqual(zeroCase.suggestedDepositAmount, 500);
    assert.strictEqual(zeroCase.isSufficientWalletBalance, false);
    assert.strictEqual(zeroCase.isBelowMinimumDeposit, false);

    // ₹57 wallet + ₹500 plan => exact ₹443 shortfall
    const case57 = calculateWalletTopUpRequirement(500, 57);
    assert.strictEqual(case57.planPricePaise, 50000);
    assert.strictEqual(case57.availableWalletBalancePaise, 5700);
    assert.strictEqual(case57.requiredAmountPaise, 44300);
    assert.strictEqual(case57.requiredAmount, 443);
    assert.strictEqual(case57.suggestedDepositAmount, 443);
    assert.strictEqual(case57.isSufficientWalletBalance, false);
    assert.strictEqual(case57.isBelowMinimumDeposit, false);

    // ₹450 wallet + ₹500 plan => shortfall ₹50 (< ₹100 min deposit) => pre-fills ₹100 cleanly
    const belowMinCase = calculateWalletTopUpRequirement(500, 450);
    assert.strictEqual(belowMinCase.requiredAmountPaise, 5000);
    assert.strictEqual(belowMinCase.requiredAmount, 50);
    assert.strictEqual(belowMinCase.isBelowMinimumDeposit, true);
    assert.strictEqual(belowMinCase.minDepositAmount, 100);
    assert.strictEqual(belowMinCase.suggestedDepositAmount, 100);

    // ₹500+ wallet => sufficient, zero shortfall
    const exactCase = calculateWalletTopUpRequirement(500, 500);
    assert.strictEqual(exactCase.requiredAmountPaise, 0);
    assert.strictEqual(exactCase.isSufficientWalletBalance, true);
    assert.strictEqual(exactCase.suggestedDepositAmount, 0);
  });

  it('2. Derives all 5 independent Checkout UI states (A-E) and Deposit Gateway statuses accurately', () => {
    const sandboxReadyCfg = {
      financialOperationsEnabled: true,
      gatewayAvailable: true,
      walletAvailable: true,
      isConfigured: true,
      isSandbox: true,
    };

    // State A: Insufficient wallet (₹57) + Sandbox Gateway Available
    const stateA = deriveCheckoutAvailability({
      gatewayConfig: sandboxReadyCfg,
      planPrice: 500,
      walletBalance: 57,
    });
    assert.strictEqual(stateA.checkoutStateMode, 'STATE_A_WALLET_INSUFFICIENT_GATEWAY_AVAILABLE');
    assert.strictEqual(stateA.gatewayEligible, true);
    assert.strictEqual(stateA.walletEligible, false);
    assert.strictEqual(stateA.addMoneyAllowed, true);
    assert.strictEqual(stateA.preferredPaymentMethod, 'upi');
    assert.strictEqual(stateA.upiButtonLabel, 'Pay ₹500 with UPI');
    assert.strictEqual(stateA.walletButtonLabel, 'Insufficient Wallet Funds');
    assert.strictEqual(stateA.addMoneyButtonLabel, 'Add ₹443 to Wallet');

    // State B: Sufficient wallet (₹500) + Sandbox Gateway Available
    const stateB = deriveCheckoutAvailability({
      gatewayConfig: sandboxReadyCfg,
      planPrice: 500,
      walletBalance: 500,
    });
    assert.strictEqual(stateB.checkoutStateMode, 'STATE_B_WALLET_SUFFICIENT_GATEWAY_AVAILABLE');
    assert.strictEqual(stateB.gatewayEligible, true);
    assert.strictEqual(stateB.walletEligible, true);
    assert.strictEqual(stateB.preferredPaymentMethod, 'upi');
    assert.strictEqual(stateB.upiButtonLabel, 'Pay ₹500 with UPI');
    assert.strictEqual(stateB.walletButtonLabel, 'Confirm & Activate Plan');

    // State C: Sufficient wallet + Gateway Unavailable (Wallet operations still permitted)
    const gatewayOfflineCfg = {
      financialOperationsEnabled: true,
      gatewayAvailable: false,
      walletAvailable: true,
      isConfigured: false,
      isSandbox: false,
    };
    const stateC = deriveCheckoutAvailability({
      gatewayConfig: gatewayOfflineCfg,
      planPrice: 500,
      walletBalance: 600,
    });
    assert.strictEqual(stateC.checkoutStateMode, 'STATE_C_WALLET_SUFFICIENT_GATEWAY_UNAVAILABLE');
    assert.strictEqual(stateC.gatewayEligible, false);
    assert.strictEqual(stateC.walletEligible, true);
    assert.strictEqual(stateC.preferredPaymentMethod, 'wallet');
    assert.strictEqual(stateC.upiButtonLabel, 'UPI Gateway Temporarily Unavailable');
    assert.strictEqual(stateC.walletButtonLabel, 'Confirm & Activate Plan');

    // State D: Insufficient wallet + Gateway Unavailable
    const stateD = deriveCheckoutAvailability({
      gatewayConfig: gatewayOfflineCfg,
      planPrice: 500,
      walletBalance: 57,
    });
    assert.strictEqual(stateD.checkoutStateMode, 'STATE_D_WALLET_INSUFFICIENT_GATEWAY_UNAVAILABLE');
    assert.strictEqual(stateD.gatewayEligible, false);
    assert.strictEqual(stateD.walletEligible, false);
    assert.strictEqual(stateD.addMoneyAllowed, false);
    assert.strictEqual(stateD.upiButtonLabel, 'UPI Gateway Temporarily Unavailable');
    assert.strictEqual(stateD.walletButtonLabel, 'Insufficient Wallet Funds');

    // State E: Financial Operations Paused
    const pausedCfg = {
      financialOperationsEnabled: false,
      gatewayAvailable: false,
      walletAvailable: false,
      isConfigured: false,
      isSandbox: true,
    };
    const stateE = deriveCheckoutAvailability({
      gatewayConfig: pausedCfg,
      planPrice: 500,
      walletBalance: 1000,
    });
    assert.strictEqual(stateE.checkoutStateMode, 'STATE_E_FINANCIAL_OPS_PAUSED');
    assert.strictEqual(stateE.financialOpsAllowed, false);
    assert.strictEqual(stateE.gatewayEligible, false);
    assert.strictEqual(stateE.walletEligible, false);
    assert.strictEqual(stateE.addMoneyAllowed, false);
    assert.strictEqual(stateE.upiButtonLabel, 'Financial Operations Paused');
    assert.strictEqual(stateE.walletButtonLabel, 'Financial Operations Paused');

    // Deposit Gateway UI status labels
    const uiSandboxOk = deriveDepositGatewayUiState({ gatewayConfig: sandboxReadyCfg });
    assert.strictEqual(uiSandboxOk.statusText, 'Razorpay Sandbox Gateway — Available');
    assert.strictEqual(uiSandboxOk.canSubmitRazorpay, true);

    const uiOffline = deriveDepositGatewayUiState({ gatewayConfig: gatewayOfflineCfg });
    assert.strictEqual(uiOffline.statusText, 'Razorpay Secure Gateway — Offline');
    assert.strictEqual(uiOffline.canSubmitRazorpay, false);

    const uiPaused = deriveDepositGatewayUiState({ gatewayConfig: pausedCfg });
    assert.strictEqual(uiPaused.statusText, 'Financial Operations Paused');
    assert.strictEqual(uiPaused.canSubmitDeposit, false);
  });

  it('3. Verifies Add Money navigation, amount pre-fill, quick presets, and checkout restoration hooks exist in UI components', () => {
    const clientRoot = path.resolve(process.cwd(), '../client/src');
    const modalSrc = fs.readFileSync(
      path.join(clientRoot, 'pages/Plans/PurchaseConfirmationModal.jsx'),
      'utf8'
    );
    const walletSrc = fs.readFileSync(
      path.join(clientRoot, 'pages/Wallet/index.jsx'),
      'utf8'
    );
    const plansSrc = fs.readFileSync(
      path.join(clientRoot, 'pages/Plans/index.jsx'),
      'utf8'
    );
    const homeSrc = fs.readFileSync(
      path.join(clientRoot, 'pages/Home/index.jsx'),
      'utf8'
    );

    assert.match(modalSrc, /deriveCheckoutAvailability/);
    assert.match(modalSrc, /id="wallet-shortfall-panel"/);
    assert.match(modalSrc, /id="add-money-to-wallet-btn"/);
    assert.match(modalSrc, /Additional Amount Required/);
    assert.match(modalSrc, /\?tab=deposit&amount=/);

    assert.match(walletSrc, /deriveDepositGatewayUiState/);
    assert.match(walletSrc, /Available Wallet Balance:/);
    assert.match(walletSrc, /\['500', '1000', '2500', '5000', '10000'\]/);
    assert.match(walletSrc, /id="wallet-pending-plan-banner"/);
    assert.match(walletSrc, /id="return-to-plan-checkout-btn"/);
    assert.match(walletSrc, /Return to Plan Checkout/);

    assert.match(plansSrc, /resumePlanId/);
    assert.match(homeSrc, /resumePlanId/);
  });

  it('4. Replica Set E2E: Health & PaymentConfig fail-closed -> index remediation -> ₹443 Razorpay sandbox deposit -> wallet refresh -> checkout return -> manual wallet purchase & GatewayPaymentClaim uniqueness', async () => {
    let replSet = null;
    let server = null;
    try {
      replSet = await MongoMemoryReplSet.create({
        replSet: { count: 1, dbName: 'minetrades_sandbox_e2e' },
        ...BINARY_OPT,
      });
      const uri = replSet.getUri();
      if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
      }
      process.env.MONGODB_URI = uri;
      await mongoose.connect(uri, { autoIndex: false, autoCreate: false });

      // Simulate isolated sandbox missing indexes (no GatewayPaymentClaim index, non-unique deposits.utr_1)
      await Promise.all([
        User.init(),
        Wallet.init(),
        Plan.init(),
        Payment.init(),
        UserPlan.init(),
        Transaction.init(),
        ReferralReward.init(),
        WebhookEvent.init(),
        Withdrawal.init(),
        DailyEarning.init(),
      ]);
      await mongoose.connection.db
        .collection('deposits')
        .createIndex({ utr: 1 }, { name: 'utr_1', sparse: true });
      await mongoose.connection.db
        .collection('deposits')
        .createIndex({ depositReference: 1 }, { name: 'depositReference_1', unique: true });

      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'staging';
      process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
      process.env.RAZORPAY_TEST_MODE_ALLOWED = 'true';
      process.env.RAZORPAY_KEY_ID = 'rzp_test_SandboxE2EKey999';
      process.env.RAZORPAY_KEY_SECRET = 'sandbox_e2e_secret_key_999';
      process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
      process.env.JWT_REFRESH_SECRET = crypto.randomBytes(32).toString('hex');
      process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

      server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      const baseUrl = `http://127.0.0.1:${port}`;

      const referrer = await User.create({
        name: 'Staging Referrer',
        email: `stg_ref_${Date.now()}@example.com`,
        password: 'Password123!',
        referralCode: 'STGREF500',
        role: 'user',
      });
      const refWallet = await Wallet.create({
        user: referrer._id,
        balance: 0,
        referralIncome: 0,
        isTest: true,
        environment: 'staging',
      });

      const user = await User.create({
        name: 'Sandbox User',
        email: `stg_user_${Date.now()}@example.com`,
        password: 'Password123!',
        referredBy: referrer._id,
        referralRewardStatus: 'PENDING',
        role: 'user',
      });
      const wallet = await Wallet.create({
        user: user._id,
        balance: 57, // Initial ₹57 wallet balance
        isTest: true,
        environment: 'staging',
      });

      const basicPlus = await Plan.create({
        name: 'Basic Plus',
        price: 500,
        durationDays: 30,
        dailyAmountPaise: 2250,
        dailyRoiRate: 2250 / 50000,
        isActive: true,
      });

      const { accessToken } = generateAuthTokens(user);

      // Step A (BEFORE remediation): Health & /payments/config fail closed cleanly
      const brokenStatus = await verifyRequiredIntegrityIndexes({ conn: mongoose });
      assert.strictEqual(brokenStatus.verified, false);
      assert.ok(
        brokenStatus.missingOrInvalid.some(
          (m) => m.collection === 'gatewaypaymentclaims' && m.reason === 'MISSING_INDEX'
        )
      );

      const healthBefore = await (await fetch(`${baseUrl}/api/v1/health`)).json();
      assert.strictEqual(healthBefore.integrityIndexesVerified, false);

      const cfgBefore = await (
        await fetch(`${baseUrl}/api/v1/payments/config`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      ).json();
      console.log('[SandboxE2E][Before]', JSON.stringify({ health: healthBefore, config: { ...cfgBefore.data, keyId: '[REDACTED]' } }));
      assert.strictEqual(cfgBefore.data.integrityIndexesReady, false);
      assert.strictEqual(cfgBefore.data.financialOperationsEnabled, false);
      assert.strictEqual(cfgBefore.data.financialOperationsFlagEnabled, true);
      assert.strictEqual(cfgBefore.data.gatewayAvailable, false);
      assert.strictEqual(cfgBefore.data.walletAvailable, false);
      assert.strictEqual(cfgBefore.data.isConfigured, false);
      assert.strictEqual(cfgBefore.data.isSandbox, true);
      assert.strictEqual(cfgBefore.data.unavailableReason, 'INTEGRITY_INDEXES_MISSING');

      // Step B: Remediate isolated sandbox DB via existing migration script
      const applied = await planOrApplyIndexMigration({
        conn: mongoose,
        apply: true,
        confirmed: true,
      });
      assert.strictEqual(applied.verification.verified, true);
      assert.strictEqual(isIntegrityIndexesReady(), true);

      const healthAfter = await (await fetch(`${baseUrl}/api/v1/health`)).json();
      assert.strictEqual(healthAfter.integrityIndexesVerified, true);

      const cfgAfter = await (
        await fetch(`${baseUrl}/api/v1/payments/config`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      ).json();
      console.log('[SandboxE2E][After]', JSON.stringify({ health: healthAfter, config: { ...cfgAfter.data, keyId: '[REDACTED]' } }));
      assert.strictEqual(cfgAfter.data.integrityIndexesReady, true);
      assert.strictEqual(cfgAfter.data.financialOperationsEnabled, true);
      assert.strictEqual(cfgAfter.data.gatewayAvailable, true);
      assert.strictEqual(cfgAfter.data.walletAvailable, true);
      assert.strictEqual(cfgAfter.data.razorpayConfigured, true);
      assert.strictEqual(cfgAfter.data.isConfigured, true);
      assert.strictEqual(cfgAfter.data.isSandbox, true);
      assert.strictEqual(cfgAfter.data.unavailableReason, null);

      // Mock Razorpay gateway for ₹443 deposit & subsequent ₹500 plan orders
      const depOrderId = 'order_sandbox_add443_01';
      const depPaymentId = 'pay_sandbox_add443_01';
      let planOrderSeq = 0;
      setRazorpayInstance({
        orders: {
          create: async (opts) => {
            assert.ok(opts.amount === 44300 || opts.amount === 50000);
            assert.strictEqual(opts.currency, 'INR');
            return {
              id:
                opts.amount === 44300
                  ? depOrderId
                  : `order_sandbox_plan_500_${++planOrderSeq}`,
              amount: opts.amount,
              currency: 'INR',
              receipt: opts.receipt,
            };
          },
          fetchPayments: async () => ({ items: [] }),
        },
        payments: {
          fetch: async (pid) => ({
            id: pid,
            order_id: depOrderId,
            status: 'captured',
            captured: true,
            amount: 44300,
            currency: 'INR',
            amount_refunded: 0,
            notes: { userId: String(user._id), mode: 'test', environment: 'staging' },
          }),
        },
      });

      // Below-minimum ₹50 deposit must fail 400 cleanly
      await assert.rejects(
        () =>
          createDepositIntent(user._id, {
            amount: 50,
            provider: 'razorpay',
            idempotencyKey: 'below_min_50',
          }),
        (err) => err.statusCode === 400
      );

      // Create ₹443 deposit intent (idempotent)
      const depIntent = await createDepositIntent(user._id, {
        amount: 443,
        provider: 'razorpay',
        idempotencyKey: 'add_money_443_key_1',
      });
      assert.strictEqual(depIntent.amount, 443);
      assert.strictEqual(depIntent.orderId, depOrderId);

      // Replay with same key returns same intent cleanly
      const depReplay = await createDepositIntent(user._id, {
        amount: 443,
        provider: 'razorpay',
        idempotencyKey: 'add_money_443_key_1',
      });
      assert.strictEqual(depReplay.isIdempotent, true);
      assert.strictEqual(depReplay.depositReference, depIntent.depositReference);

      // Verify captured ₹443 Razorpay sandbox deposit
      const depSig = signRazorpayPayload(
        depOrderId,
        depPaymentId,
        process.env.RAZORPAY_KEY_SECRET
      );
      const depVerify = await verifyDeposit(user._id, {
        depositReference: depIntent.depositReference,
        orderId: depOrderId,
        paymentId: depPaymentId,
        signature: depSig,
      });
      assert.strictEqual(depVerify.success, true);

      // Authoritative wallet balance refreshed from ₹57 to ₹500 + 1 Transaction created
      const walletRes = await (
        await fetch(`${baseUrl}/api/v1/wallet`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      ).json();
      assert.strictEqual(walletRes.wallet.balance, 500);
      assert.strictEqual(
        await Transaction.countDocuments({ user: user._id, reference: depIntent.depositReference }),
        1
      );

      // Re-verifying the same deposit is idempotent (still ₹500)
      const depVerifyDup = await verifyDeposit(user._id, {
        depositReference: depIntent.depositReference,
        orderId: depOrderId,
        paymentId: depPaymentId,
        signature: depSig,
      });
      assert.strictEqual(depVerifyDup.isAlreadyVerified, true);
      assert.strictEqual((await Wallet.findById(wallet._id)).balance, 500);

      // GatewayPaymentClaim prevents reusing depPaymentId on a plan purchase
      const stealPlanOrder = await createPaymentOrder(user._id, basicPlus._id, {
        idempotencyKey: 'steal_claim_plan_1',
      });
      const claimDoc = await GatewayPaymentClaim.findOne({ paymentId: depPaymentId });
      assert.ok(claimDoc && claimDoc.entityType === 'deposit');
      await assert.rejects(
        () =>
          verifyPayment(user._id, {
            orderId: stealPlanOrder.orderId,
            paymentId: depPaymentId,
            signature: signRazorpayPayload(
              stealPlanOrder.orderId,
              depPaymentId,
              process.env.RAZORPAY_KEY_SECRET
            ),
          }),
        (err) => err.statusCode === 400 || err.statusCode === 409
      );

      // Returning to Plan Checkout: no plan was auto-purchased after deposit!
      assert.strictEqual(await UserPlan.countDocuments({ user: user._id }), 0);

      // User confirms wallet purchase manually (₹500 - ₹500 = ₹0, 1 UserPlan)
      const manualPurchase = await purchasePlan(user._id, basicPlus._id, {
        idempotencyKey: 'post_topup_manual_confirm_1',
      });
      assert.strictEqual(manualPurchase.walletBalance, 0);
      assert.strictEqual(await UserPlan.countDocuments({ user: user._id }), 1);

      // Direct UPI purchase by a referred user with ₹57 wallet triggers ₹150 referrer reward once
      const upiBuyer = await User.create({
        name: 'Sandbox Direct Buyer',
        email: `stg_upi_buyer_${Date.now()}@example.com`,
        password: 'Password123!',
        referredBy: referrer._id,
        referralRewardStatus: 'PENDING',
        role: 'user',
      });
      const upiBuyerWallet = await Wallet.create({
        user: upiBuyer._id,
        balance: 57,
        isTest: true,
        environment: 'staging',
      });
      const directOrder = await createPaymentOrder(upiBuyer._id, basicPlus._id, {
        idempotencyKey: 'direct_upi_ref_reward_1',
      });
      setRazorpayInstance({
        orders: {
          create: async () => directOrder,
          fetchPayments: async () => ({ items: [] }),
        },
        payments: {
          fetch: async (pid) => ({
            id: pid,
            order_id: directOrder.orderId,
            status: 'captured',
            captured: true,
            amount: 50000,
            currency: 'INR',
            amount_refunded: 0,
            notes: { userId: String(upiBuyer._id), mode: 'test', environment: 'staging' },
          }),
        },
      });
      const upiPayId = 'pay_sandbox_direct_500_01';
      const verifyDirect = await verifyPayment(upiBuyer._id, {
        orderId: directOrder.orderId,
        paymentId: upiPayId,
        signature: signRazorpayPayload(
          directOrder.orderId,
          upiPayId,
          process.env.RAZORPAY_KEY_SECRET
        ),
      });
      assert.strictEqual(verifyDirect.success, true);
      assert.strictEqual((await Wallet.findById(upiBuyerWallet._id)).balance, 57);
      assert.strictEqual((await Wallet.findById(refWallet._id)).balance, 150);
      assert.strictEqual(await ReferralReward.countDocuments({ referrer: referrer._id }), 1);

      // Staging deposit cannot credit live wallet (cross-environment isolation preserved)
      const liveWalletUser = await User.create({
        name: 'Live Wallet User',
        email: `live_usr_${Date.now()}@example.com`,
        password: 'Password123!',
        role: 'user',
      });
      await Wallet.create({
        user: liveWalletUser._id,
        balance: 0,
        isTest: false,
        environment: 'production',
      });
      await assert.rejects(
        () =>
          createDepositIntent(liveWalletUser._id, {
            amount: 500,
            provider: 'razorpay',
            idempotencyKey: 'cross_env_block_1',
          }),
        (err) => err.statusCode === 403
      );
    } finally {
      if (server) {
        await new Promise((resolve) => server.close(resolve));
      }
      await mongoose.disconnect();
      restoreEnv();
      if (replSet) await replSet.stop();
    }
  });

  it('5. Enforces financial availability reason codes cleanly and blocks rzp_live_ keys outside production', async () => {
    // 5a. All backend unavailability reason codes map to distinct UI explanations
    const maint = resolveAvailabilityNotice({
      financialOperationsEnabled: false,
      unavailableReason: 'FINANCIAL_OPERATIONS_DISABLED',
    });
    assert.strictEqual(maint.category, 'maintenance');
    assert.match(maint.title, /Maintenance Mode/);

    const dbFail = resolveAvailabilityNotice({
      financialOperationsEnabled: false,
      unavailableReason: 'INTEGRITY_INDEXES_MISSING',
    });
    assert.strictEqual(dbFail.category, 'integrity_failure');
    assert.match(dbFail.title, /Database Integrity Verification Failed/);

    const modeMismatch = resolveAvailabilityNotice({
      financialOperationsEnabled: true,
      gatewayAvailable: false,
      unavailableReason: 'GATEWAY_MODE_MISMATCH',
    });
    assert.strictEqual(modeMismatch.category, 'gateway_mode_mismatch');
    assert.match(modeMismatch.title, /Mode Mismatch/);

    const unconfigured = resolveAvailabilityNotice({
      financialOperationsEnabled: true,
      gatewayAvailable: false,
      unavailableReason: 'GATEWAY_UNCONFIGURED',
    });
    assert.strictEqual(unconfigured.category, 'gateway_unavailable');

    const netErr = resolveAvailabilityNotice({
      financialOperationsEnabled: false,
      unavailableReason: 'SERVICE_UNAVAILABLE',
    });
    assert.strictEqual(netErr.category, 'network_error');

    // 5b. Zero-balance wallet in ready sandbox still keeps Direct UPI Gateway enabled
    const zeroDirectState = deriveCheckoutAvailability({
      gatewayConfig: {
        financialOperationsEnabled: true,
        gatewayAvailable: true,
        walletAvailable: true,
        isConfigured: true,
        isSandbox: true,
      },
      planPrice: 500,
      walletBalance: 0,
    });
    assert.strictEqual(zeroDirectState.gatewayEligible, true);
    assert.strictEqual(zeroDirectState.walletEligible, false);
    assert.strictEqual(zeroDirectState.upiButtonLabel, 'Pay ₹500 with UPI');
    assert.strictEqual(zeroDirectState.addMoneyButtonLabel, 'Add ₹500 to Wallet');

    // 5c. Live Razorpay key (rzp_live_) in development fails closed with GATEWAY_MODE_MISMATCH
    resetIntegrityIndexStatus();
    process.env.NODE_ENV = 'development';
    process.env.APP_ENV = 'development';
    process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
    process.env.RAZORPAY_KEY_ID = 'rzp_live_blockedInDevKey999';
    process.env.RAZORPAY_KEY_SECRET = 'live_secret_blocked_999';

    const devLiveCfg = getPaymentConfig();
    assert.strictEqual(devLiveCfg.financialOperationsEnabled, true);
    assert.strictEqual(devLiveCfg.gatewayAvailable, false);
    assert.strictEqual(devLiveCfg.isConfigured, false);
    assert.strictEqual(devLiveCfg.unavailableReason, 'GATEWAY_MODE_MISMATCH');

    await assert.rejects(
      () => createPaymentOrder(new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()),
      (err) => err.statusCode === 403 && err.code === 'ERR_LIVE_KEY_IN_SANDBOX'
    );

    const fakeUserId = new mongoose.Types.ObjectId();
    const origFindWallet = Wallet.findOne;
    const origFindDeposit = Deposit.findOne;
    Wallet.findOne = async () => ({ _id: new mongoose.Types.ObjectId(), user: fakeUserId, balance: 0 });
    Deposit.findOne = async () => null;
    try {
      await assert.rejects(
        () =>
          createDepositIntent(fakeUserId, {
            amount: 500,
            provider: 'razorpay',
            idempotencyKey: 'dev_live_block_1',
          }),
        (err) => err.statusCode === 403 && err.code === 'ERR_LIVE_KEY_IN_SANDBOX'
      );
    } finally {
      Wallet.findOne = origFindWallet;
      Deposit.findOne = origFindDeposit;
    }

    // 5d. Explicit FINANCIAL_OPERATIONS_ENABLED=false in development pauses operations
    process.env.FINANCIAL_OPERATIONS_ENABLED = 'false';
    const pausedCfg = getPaymentConfig();
    assert.strictEqual(pausedCfg.financialOperationsFlagEnabled, false);
    assert.strictEqual(pausedCfg.financialOperationsEnabled, false);
    assert.strictEqual(pausedCfg.gatewayAvailable, false);
    assert.strictEqual(pausedCfg.walletAvailable, false);
    assert.strictEqual(pausedCfg.unavailableReason, 'FINANCIAL_OPERATIONS_DISABLED');
  });
});
