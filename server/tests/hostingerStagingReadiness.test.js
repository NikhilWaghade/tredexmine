/**
 * ============================================================================
 * HOSTINGER STAGING DEPLOYMENT & ISOLATION REGRESSION TESTS
 * File: server/tests/hostingerStagingReadiness.test.js
 * ============================================================================
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import app from '../src/app.js';
import {
  validateProductionEnv,
  resolveDeploymentEnv,
  isSchedulerEnabled,
  isFinancialOperationsEnabled,
  extractMongoDbName,
} from '../src/config/validateEnv.js';
import {
  classifyFinancialRecordProvenance,
  FINANCIAL_PROVENANCE,
} from '../src/config/financialProvenance.js';
import { validateJwtConfig, generateAccessToken, getRefreshCookieOptions } from '../src/utils/tokenService.js';
import { getDurabilityOptions, validateDurabilityPolicy } from '../src/config/db.js';
import { getBankTransferConfig } from '../src/config/bankTransferConfig.js';
import { getRazorpayInstance, setRazorpayInstance } from '../src/config/razorpay.js';
import { encryptPayoutData, decryptPayoutData } from '../src/utils/cryptoService.js';
import {
  createWalletForUser,
  createDepositIntent,
  verifyDeposit,
  processDepositCredit,
  reconcileDepositRecord,
  submitBankDepositRequest,
  approveDepositAdmin,
  createWithdrawalRequest,
  cancelWithdrawalRequest,
  approveWithdrawalAdmin,
  rejectWithdrawalAdmin,
  processWithdrawalAdmin,
  completeWithdrawalAdmin,
  reconcileWithdrawalRefund,
  resolveQuarantinedWithdrawalAdmin,
  revealWithdrawalPayoutAdmin,
} from '../src/services/walletService.js';
import {
  createPaymentOrder,
  verifyPayment,
  handleWebhookEvent,
  getPaymentConfig,
} from '../src/services/paymentService.js';
import { processReferralRewardForPlanPurchase } from '../src/services/referralService.js';
import { purchasePlan } from '../src/services/planService.js';
import { processDailyEarningForSubscription, startDailyEarningsScheduler, stopDailyEarningsScheduler, isDailyEarningsSchedulerRunning } from '../src/services/dailyEarningService.js';
import {
  startWebhookReconciliationScheduler,
  stopWebhookReconciliationScheduler,
  isWebhookReconciliationSchedulerRunning,
  runStaleWebhookReconciliationBatch,
} from '../src/services/webhookReconciliationService.js';
import { User } from '../src/models/User.js';
import { Wallet } from '../src/models/Wallet.js';
import { Deposit } from '../src/models/Deposit.js';
import { Payment } from '../src/models/Payment.js';
import { Plan } from '../src/models/Plan.js';
import { UserPlan } from '../src/models/UserPlan.js';
import { DailyEarning } from '../src/models/DailyEarning.js';
import { Transaction } from '../src/models/Transaction.js';
import { WebhookEvent } from '../src/models/WebhookEvent.js';
import { ReferralReward } from '../src/models/ReferralReward.js';
import { AuditLog } from '../src/models/AuditLog.js';
import { Withdrawal } from '../src/models/Withdrawal.js';

const BASE_PROD_ENV = {
  NODE_ENV: 'production',
  MONGODB_URI: 'mongodb+srv://produser:prodpass@cluster.mongodb.net/minetrades_prod?retryWrites=true&w=majority',
  JWT_SECRET: 'prod_jwt_access_secret_distinct_at_least_32_characters_01',
  JWT_REFRESH_SECRET: 'prod_jwt_refresh_secret_distinct_at_least_32_characters_02',
  RAZORPAY_KEY_ID: 'rzp_live_productionKey123456',
  RAZORPAY_KEY_SECRET: 'rzp_live_secret_value_abcdef123456',
  RAZORPAY_WEBHOOK_SECRET: 'prod_webhook_secret_at_least_32_characters_long_xyz',
  CLIENT_URL: 'https://minetrades.in',
};

const BASE_STAGING_ENV = {
  NODE_ENV: 'production',
  APP_ENV: 'staging',
  RAZORPAY_TEST_MODE_ALLOWED: 'true',
  MONGODB_URI: 'mongodb+srv://stguser:stgpass@cluster.mongodb.net/minetrades_staging?retryWrites=true&w=majority',
  JWT_SECRET: 'staging_jwt_access_secret_distinct_at_least_32_chars_01',
  JWT_REFRESH_SECRET: 'staging_jwt_refresh_secret_distinct_at_least_32_chars_02',
  ENCRYPTION_KEY: 'staging_dedicated_encryption_key_at_least_32_chars_03',
  RAZORPAY_KEY_ID: 'rzp_test_hostingerStagingKey1234',
  RAZORPAY_KEY_SECRET: 'staging_rzp_secret_value_987654321',
  RAZORPAY_WEBHOOK_SECRET: 'staging_webhook_secret_at_least_32_characters_long_abc',
  CLIENT_URL: 'https://staging-app.hostingersite.com',
  STAGING_CLIENT_URL: 'https://preview-staging.hostingersite.com',
};

const tryValidateEnv = (env) => {
  try {
    validateProductionEnv(env);
    validateJwtConfig(env);
    return null;
  } catch (err) {
    return err;
  }
};

const rawHttpRequest = (server, opts, body = null) =>
  new Promise((resolve, reject) => {
    const port = server.address().port;
    const req = http.request({ hostname: '127.0.0.1', port, ...opts }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: data, json });
      });
    });
    req.on('error', reject);
    if (body !== null) {
      const payload = typeof body === 'string' ? body : JSON.stringify(body);
      req.setHeader('Content-Type', 'application/json');
      req.write(payload);
    }
    req.end();
  });

describe('Hostinger Staging Readiness & Financial Isolation Tests', () => {
  describe('1-7 & 14. Environment Validation, Razorpay Gates & Encryption Key Requirements', () => {
    it('1. Keeps existing Render production configuration backward compatible without APP_ENV or ENCRYPTION_KEY', () => {
      assert.strictEqual(tryValidateEnv(BASE_PROD_ENV), null);
      const resolved = resolveDeploymentEnv(BASE_PROD_ENV);
      assert.strictEqual(resolved.nodeEnv, 'production');
      assert.strictEqual(resolved.appEnv, 'production');
      assert.strictEqual(resolved.isProduction, true);
      assert.strictEqual(resolved.isStaging, false);
    });

    it('2. Rejects Razorpay Test Mode credentials and RAZORPAY_TEST_MODE_ALLOWED=true in production', () => {
      const errDefault = tryValidateEnv({
        ...BASE_PROD_ENV,
        RAZORPAY_KEY_ID: 'rzp_test_someSandboxKey123',
      });
      assert.ok(errDefault);
      assert.strictEqual(errDefault.code, 'ERR_ENV_INVALID');

      const errExplicitProd = tryValidateEnv({
        ...BASE_PROD_ENV,
        APP_ENV: 'production',
        RAZORPAY_TEST_MODE_ALLOWED: 'true',
        RAZORPAY_KEY_ID: 'rzp_test_someSandboxKey123',
      });
      assert.ok(errExplicitProd);
      assert.strictEqual(errExplicitProd.code, 'ERR_ENV_INVALID');
      assert.match(errExplicitProd.message, /ERR_RAZORPAY_TEST_MODE_FORBIDDEN/);
    });

    it('3. Rejects Razorpay Live Mode credentials (rzp_live_*) when APP_ENV=staging', () => {
      const err = tryValidateEnv({
        ...BASE_STAGING_ENV,
        RAZORPAY_KEY_ID: 'rzp_live_forbiddenInStaging123',
      });
      assert.ok(err);
      assert.strictEqual(err.code, 'ERR_ENV_INVALID');
      assert.match(err.message, /ERR_LIVE_KEY_IN_STAGING/);
    });

    it('4. Requires explicit RAZORPAY_TEST_MODE_ALLOWED=true for APP_ENV=staging', () => {
      const withoutFlag = { ...BASE_STAGING_ENV };
      delete withoutFlag.RAZORPAY_TEST_MODE_ALLOWED;
      const err1 = tryValidateEnv(withoutFlag);
      assert.ok(err1);
      assert.strictEqual(err1.code, 'ERR_ENV_INVALID');
      assert.match(err1.message, /ERR_RAZORPAY_TEST_MODE_NOT_AUTHORIZED/);

      const falseFlag = { ...BASE_STAGING_ENV, RAZORPAY_TEST_MODE_ALLOWED: 'false' };
      const err2 = tryValidateEnv(falseFlag);
      assert.ok(err2);
      assert.strictEqual(err2.code, 'ERR_ENV_INVALID');
    });

    it('5. Accepts valid isolated staging configuration with NODE_ENV=production, APP_ENV=staging, and rzp_test_*', () => {
      assert.strictEqual(tryValidateEnv(BASE_STAGING_ENV), null);
      const resolved = resolveDeploymentEnv(BASE_STAGING_ENV);
      assert.strictEqual(resolved.nodeEnv, 'production');
      assert.strictEqual(resolved.appEnv, 'staging');
      assert.strictEqual(resolved.isProduction, false);
      assert.strictEqual(resolved.isStaging, true);
      assert.strictEqual(resolved.razorpayTestModeAllowed, true);
    });

    it('6. Fails closed on invalid/contradictory combinations, wrong DB name, unknown key prefix, and prod origins in staging', () => {
      // Contradictory APP_ENV=staging + NODE_ENV=development
      assert.strictEqual(
        tryValidateEnv({ ...BASE_STAGING_ENV, NODE_ENV: 'development' })?.code,
        'ERR_ENV_INVALID'
      );
      // Contradictory NODE_ENV=production + APP_ENV=development
      assert.strictEqual(
        tryValidateEnv({ ...BASE_PROD_ENV, APP_ENV: 'development' })?.code,
        'ERR_ENV_INVALID'
      );
      // Unknown APP_ENV
      assert.strictEqual(
        tryValidateEnv({ ...BASE_PROD_ENV, APP_ENV: 'uat' })?.code,
        'ERR_ENV_INVALID'
      );
      // Unknown Razorpay key prefix
      const unknownPrefixErr = tryValidateEnv({
        ...BASE_STAGING_ENV,
        RAZORPAY_KEY_ID: 'sk_test_unknownPrefix123',
      });
      assert.strictEqual(unknownPrefixErr?.code, 'ERR_ENV_INVALID');
      assert.match(unknownPrefixErr.message, /ERR_RAZORPAY_KEY_PREFIX_INVALID/);

      // Staging must target minetrades_staging DB
      const wrongDbErr = tryValidateEnv({
        ...BASE_STAGING_ENV,
        MONGODB_URI: 'mongodb+srv://stg:pass@cluster.mongodb.net/minetrades_prod?retryWrites=true',
      });
      assert.strictEqual(wrongDbErr?.code, 'ERR_ENV_INVALID');
      assert.match(wrongDbErr.message, /minetrades_staging/);

      // Production must never target minetrades_staging
      const prodUsingStagingDbErr = tryValidateEnv({
        ...BASE_PROD_ENV,
        MONGODB_URI: 'mongodb+srv://prod:pass@cluster.mongodb.net/minetrades_staging?retryWrites=true',
      });
      assert.strictEqual(prodUsingStagingDbErr?.code, 'ERR_ENV_INVALID');

      // Staging cannot configure minetrades.in as CLIENT_URL
      const prodOriginErr = tryValidateEnv({
        ...BASE_STAGING_ENV,
        CLIENT_URL: 'https://minetrades.in',
      });
      assert.strictEqual(prodOriginErr?.code, 'ERR_ENV_INVALID');
      assert.match(prodOriginErr.message, /ERR_PRODUCTION_ORIGIN_IN_STAGING/);
    });

    it('7 & 14. Rejects placeholder secrets and requires dedicated strong ENCRYPTION_KEY in staging', () => {
      // Placeholder Razorpay secret
      assert.strictEqual(
        tryValidateEnv({ ...BASE_STAGING_ENV, RAZORPAY_KEY_SECRET: 'change_me_secret' })?.code,
        'ERR_ENV_INVALID'
      );
      // Weak webhook secret
      assert.strictEqual(
        tryValidateEnv({ ...BASE_STAGING_ENV, RAZORPAY_WEBHOOK_SECRET: 'short_webhook_secret' })?.code,
        'ERR_ENV_INVALID'
      );
      // Missing ENCRYPTION_KEY in staging
      const missingEnc = { ...BASE_STAGING_ENV };
      delete missingEnc.ENCRYPTION_KEY;
      const errMissingEnc = tryValidateEnv(missingEnc);
      assert.strictEqual(errMissingEnc?.code, 'ERR_ENV_INVALID');
      assert.match(errMissingEnc.message, /ERR_ENCRYPTION_KEY_MISSING/);

      // Insecure default fallback ENCRYPTION_KEY rejected in staging
      const defaultEncErr = tryValidateEnv({
        ...BASE_STAGING_ENV,
        ENCRYPTION_KEY: 'minetrades_default_secure_vault_key_2026',
      });
      assert.strictEqual(defaultEncErr?.code, 'ERR_ENV_INVALID');

      // ENCRYPTION_KEY equal to JWT_SECRET rejected in staging
      const reusedJwtEncErr = tryValidateEnv({
        ...BASE_STAGING_ENV,
        ENCRYPTION_KEY: BASE_STAGING_ENV.JWT_SECRET,
      });
      assert.strictEqual(reusedJwtEncErr?.code, 'ERR_ENV_INVALID');
      assert.match(reusedJwtEncErr.message, /ERR_ENCRYPTION_KEY_REUSED/);
    });
  });

  describe('8, 11, 13 & 15. Security Boundaries, Schedulers, DB Durability, Crypto & Origin Isolation', () => {
    const envKeys = [
      'NODE_ENV',
      'APP_ENV',
      'RAZORPAY_TEST_MODE_ALLOWED',
      'CLIENT_URL',
      'STAGING_CLIENT_URL',
      'JWT_SECRET',
      'JWT_REFRESH_SECRET',
      'ENCRYPTION_KEY',
      'DEV_ADMIN_PROVISION_SECRET',
      'ENABLE_TEST_PAYMENT_SIMULATION',
      'BANK_TRANSFER_ENABLED',
      'BANK_DEPOSIT_ENABLED',
      'MANUAL_WITHDRAWAL_ENABLED',
      'BANK_TRANSFER_TEST_MODE',
      'DAILY_EARNINGS_SCHEDULER_ENABLED',
      'WEBHOOK_RECONCILIATION_SCHEDULER_ENABLED',
    ];
    let saved = {};
    let server;

    before(async () => {
      for (const k of envKeys) saved[k] = process.env[k];
      server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    });

    after(async () => {
      stopDailyEarningsScheduler();
      stopWebhookReconciliationScheduler();
      for (const k of envKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      if (server) {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('8 & 15. Disables dev endpoints, mock deposits, and bank transfers in staging while isolating CORS/CSRF origins and cookies', async () => {
      Object.assign(process.env, {
        ...BASE_STAGING_ENV,
        DEV_ADMIN_PROVISION_SECRET: 'dev_secret_even_if_present_32_characters_long',
        ENABLE_TEST_PAYMENT_SIMULATION: 'true',
      });
      delete process.env.BANK_TRANSFER_ENABLED;
      delete process.env.BANK_DEPOSIT_ENABLED;
      delete process.env.MANUAL_WITHDRAWAL_ENABLED;
      process.env.BANK_TRANSFER_TEST_MODE = 'true';

      // Dev admin provisioning route returns 404
      const devAdminRes = await rawHttpRequest(
        server,
        {
          method: 'POST',
          path: '/api/v1/auth/dev-provision-admin',
          headers: { 'x-dev-provision-secret': process.env.DEV_ADMIN_PROVISION_SECRET },
        },
        { email: 'x@test.in', password: 'Password123!' }
      );
      assert.strictEqual(devAdminRes.status, 404);

      // Dev plan purchase simulation route returns 404
      const devSimRes = await rawHttpRequest(
        server,
        { method: 'POST', path: '/api/v1/payments/dev-simulate-plan-purchase' },
        { planId: new mongoose.Types.ObjectId().toString() }
      );
      assert.strictEqual(devSimRes.status, 404);

      // Mock deposit rejected in staging
      await assert.rejects(
        () =>
          createDepositIntent(new mongoose.Types.ObjectId(), {
            amount: 500,
            provider: 'mock',
            idempotencyKey: 'mock_blocked_staging_01',
          }),
        (err) => err.statusCode === 403 && err.code === 'ERR_PRODUCTION_BLOCKED'
      );

      // Manual bank transfer & withdrawal remain disabled by default in staging
      const bankCfg = getBankTransferConfig();
      assert.strictEqual(bankCfg.isProd, true);
      assert.strictEqual(bankCfg.isTestMode, false);
      assert.strictEqual(bankCfg.bankTransferEnabled, false);
      assert.strictEqual(bankCfg.bankDepositEnabled, false);
      assert.strictEqual(bankCfg.manualWithdrawalEnabled, false);

      // CORS & CSRF in staging accept staging origin and reject production minetrades.in
      const stagingCors = await rawHttpRequest(server, {
        method: 'OPTIONS',
        path: '/api/v1/health',
        headers: {
          Origin: 'https://staging-app.hostingersite.com',
          'Access-Control-Request-Method': 'GET',
        },
      });
      assert.strictEqual(
        stagingCors.headers['access-control-allow-origin'],
        'https://staging-app.hostingersite.com'
      );

      const prodOriginBlockedCors = await rawHttpRequest(server, {
        method: 'OPTIONS',
        path: '/api/v1/health',
        headers: {
          Origin: 'https://minetrades.in',
          'Access-Control-Request-Method': 'GET',
        },
      });
      assert.strictEqual(prodOriginBlockedCors.status, 403);

      const prodOriginBlockedCsrf = await rawHttpRequest(
        server,
        {
          method: 'POST',
          path: '/api/v1/auth/refresh',
          headers: { Origin: 'https://minetrades.in' },
        },
        {}
      );
      assert.strictEqual(prodOriginBlockedCsrf.status, 403);

      const stagingCsrfAllowed = await rawHttpRequest(
        server,
        {
          method: 'POST',
          path: '/api/v1/auth/refresh',
          headers: { Origin: 'https://staging-app.hostingersite.com' },
        },
        {}
      );
      // Passes CSRF and hits missing refresh token check (401, not 403)
      assert.strictEqual(stagingCsrfAllowed.status, 401);

      // Refresh cookie options stay hardened in staging
      const cookieOpts = getRefreshCookieOptions();
      assert.strictEqual(cookieOpts.httpOnly, true);
      assert.strictEqual(cookieOpts.secure, true);
      assert.strictEqual(cookieOpts.sameSite, 'none');

      // Production CORS compatibility preserved when APP_ENV is absent
      process.env.APP_ENV = '';
      process.env.CLIENT_URL = BASE_PROD_ENV.CLIENT_URL;
      const prodCors = await rawHttpRequest(server, {
        method: 'OPTIONS',
        path: '/api/v1/health',
        headers: {
          Origin: 'https://minetrades.in',
          'Access-Control-Request-Method': 'GET',
        },
      });
      assert.strictEqual(prodCors.headers['access-control-allow-origin'], 'https://minetrades.in');
    });

    it('11. Disables background schedulers independently in production and defaults both off in staging', () => {
      stopDailyEarningsScheduler();
      stopWebhookReconciliationScheduler();

      // Production default: both enabled unless disabled individually
      process.env.NODE_ENV = 'production';
      delete process.env.APP_ENV;
      delete process.env.DAILY_EARNINGS_SCHEDULER_ENABLED;
      delete process.env.WEBHOOK_RECONCILIATION_SCHEDULER_ENABLED;

      assert.strictEqual(isSchedulerEnabled('DAILY_EARNINGS_SCHEDULER_ENABLED'), true);
      assert.strictEqual(isSchedulerEnabled('WEBHOOK_RECONCILIATION_SCHEDULER_ENABLED'), true);

      // Disable daily earnings independently
      process.env.DAILY_EARNINGS_SCHEDULER_ENABLED = 'false';
      startDailyEarningsScheduler({ forceInTest: true, intervalMs: 60000 });
      startWebhookReconciliationScheduler({ intervalMs: 60000 });
      assert.strictEqual(isDailyEarningsSchedulerRunning(), false);
      assert.strictEqual(isWebhookReconciliationSchedulerRunning(), true);
      stopWebhookReconciliationScheduler();

      // Disable webhook reconciliation independently while daily earnings runs
      delete process.env.DAILY_EARNINGS_SCHEDULER_ENABLED;
      process.env.WEBHOOK_RECONCILIATION_SCHEDULER_ENABLED = 'false';
      startDailyEarningsScheduler({ forceInTest: true, intervalMs: 60000 });
      startWebhookReconciliationScheduler({ intervalMs: 60000 });
      startWebhookReconciliationScheduler({ intervalMs: 60000 });
      assert.strictEqual(isDailyEarningsSchedulerRunning(), true);
      assert.strictEqual(isWebhookReconciliationSchedulerRunning(), false);
      stopDailyEarningsScheduler();
      stopDailyEarningsScheduler(); // Repeated stop safe

      // Staging defaults BOTH schedulers to disabled when unset
      process.env.APP_ENV = 'staging';
      delete process.env.DAILY_EARNINGS_SCHEDULER_ENABLED;
      delete process.env.WEBHOOK_RECONCILIATION_SCHEDULER_ENABLED;

      assert.strictEqual(isSchedulerEnabled('DAILY_EARNINGS_SCHEDULER_ENABLED'), false);
      assert.strictEqual(isSchedulerEnabled('WEBHOOK_RECONCILIATION_SCHEDULER_ENABLED'), false);
      startDailyEarningsScheduler({ forceInTest: true, intervalMs: 60000 });
      startWebhookReconciliationScheduler({ intervalMs: 60000 });
      assert.strictEqual(isDailyEarningsSchedulerRunning(), false);
      assert.strictEqual(isWebhookReconciliationSchedulerRunning(), false);

      // Explicit true enables staging schedulers for isolated testing
      process.env.WEBHOOK_RECONCILIATION_SCHEDULER_ENABLED = 'true';
      startWebhookReconciliationScheduler({ intervalMs: 60000 });
      assert.strictEqual(isWebhookReconciliationSchedulerRunning(), true);
      stopWebhookReconciliationScheduler();
    });

    it('13 & 14 & 15. Enforces DB durability in staging and preserves production payout decryption compatibility', () => {
      Object.assign(process.env, BASE_STAGING_ENV);
      const opts = getDurabilityOptions();
      assert.strictEqual(opts.w, 'majority');
      assert.strictEqual(opts.journal, true);
      assert.throws(() => validateDurabilityPolicy(process.env.NODE_ENV, 'Single', opts), /FATAL TOPOLOGY/);
      assert.strictEqual(validateDurabilityPolicy(process.env.NODE_ENV, 'ReplicaSetWithPrimary', opts).isCompliant, true);

      // Staging runtime encryption fails closed if ENCRYPTION_KEY is missing or reused
      process.env.ENCRYPTION_KEY = process.env.JWT_SECRET;
      assert.throws(
        () => encryptPayoutData({ upiId: 'staging@upi' }),
        (err) => err.code === 'ERR_STAGING_ENCRYPTION_KEY_INVALID'
      );

      // Valid staging ENCRYPTION_KEY works
      process.env.ENCRYPTION_KEY = BASE_STAGING_ENV.ENCRYPTION_KEY;
      const stgEncrypted = encryptPayoutData({ upiId: 'staging@upi' });
      assert.deepStrictEqual(decryptPayoutData(stgEncrypted), { upiId: 'staging@upi' });

      // Existing production payout encrypted via JWT_SECRET fallback remains decryptable in production
      delete process.env.APP_ENV;
      delete process.env.ENCRYPTION_KEY;
      process.env.NODE_ENV = 'production';
      process.env.JWT_SECRET = BASE_PROD_ENV.JWT_SECRET;
      const legacyEncrypted = encryptPayoutData({ accountNumber: '123456789012' });
      assert.deepStrictEqual(decryptPayoutData(legacyEncrypted), { accountNumber: '123456789012' });
    });
  });

  describe('9, 10 & 12. Financial Test Data Isolation, Idempotency & Concurrency', () => {
    const userId = new mongoose.Types.ObjectId();
    const referrerId = new mongoose.Types.ObjectId();
    const planId = new mongoose.Types.ObjectId();
    let users;
    let wallets;
    let deposits;
    let payments;
    let plans;
    let userPlans;
    let transactions;
    let dailyEarnings;
    let webhookEvents;
    let referralRewards;
    let savedEnv;
    let origHooks;
    let orderSeq = 0;

    const signPayment = (orderId, paymentId) =>
      crypto
        .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update(`${orderId}|${paymentId}`)
        .digest('hex');

    const signWebhook = (rawBody) =>
      crypto
        .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
        .update(rawBody)
        .digest('hex');

    before(() => {
      savedEnv = { ...process.env };
      origHooks = {
        UserFindById: User.findById,
        UserUpdateOne: User.updateOne,
        WalletFindOne: Wallet.findOne,
        WalletCreate: Wallet.create,
        WalletFindOneAndUpdate: Wallet.findOneAndUpdate,
        DepositCreate: Deposit.create,
        DepositFindOne: Deposit.findOne,
        DepositFindById: Deposit.findById,
        DepositFindOneAndUpdate: Deposit.findOneAndUpdate,
        DepositUpdateOne: Deposit.updateOne,
        PaymentCreate: Payment.create,
        PaymentFindOne: Payment.findOne,
        PlanFindOne: Plan.findOne,
        PlanFindById: Plan.findById,
        UserPlanCreate: UserPlan.create,
        UserPlanFindOne: UserPlan.findOne,
        UserPlanFindById: UserPlan.findById,
        TransactionCreate: Transaction.create,
        TransactionFindOne: Transaction.findOne,
        DailyEarningFindOne: DailyEarning.findOne,
        DailyEarningCreate: DailyEarning.create,
        DailyEarningFindOneAndUpdate: DailyEarning.findOneAndUpdate,
        DailyEarningCountDocuments: DailyEarning.countDocuments,
        WebhookEventCreate: WebhookEvent.create,
        WebhookEventFindOne: WebhookEvent.findOne,
        WebhookEventFind: WebhookEvent.find,
        WebhookEventFindOneAndUpdate: WebhookEvent.findOneAndUpdate,
        WebhookEventUpdateOne: WebhookEvent.updateOne,
        ReferralRewardCreate: ReferralReward.create,
        AuditLogCreate: AuditLog.create,
        WithdrawalCreate: Withdrawal.create,
        WithdrawalFindOne: Withdrawal.findOne,
        WithdrawalFindById: Withdrawal.findById,
        WithdrawalFindOneAndUpdate: Withdrawal.findOneAndUpdate,
        WithdrawalUpdateOne: Withdrawal.updateOne,
        rzpInstance: getRazorpayInstance(),
      };
    });

    after(() => {
      User.findById = origHooks.UserFindById;
      User.updateOne = origHooks.UserUpdateOne;
      Wallet.findOne = origHooks.WalletFindOne;
      Wallet.create = origHooks.WalletCreate;
      Wallet.findOneAndUpdate = origHooks.WalletFindOneAndUpdate;
      Deposit.create = origHooks.DepositCreate;
      Deposit.findOne = origHooks.DepositFindOne;
      Deposit.findById = origHooks.DepositFindById;
      Deposit.findOneAndUpdate = origHooks.DepositFindOneAndUpdate;
      Deposit.updateOne = origHooks.DepositUpdateOne;
      Payment.create = origHooks.PaymentCreate;
      Payment.findOne = origHooks.PaymentFindOne;
      Plan.findOne = origHooks.PlanFindOne;
      Plan.findById = origHooks.PlanFindById;
      UserPlan.create = origHooks.UserPlanCreate;
      UserPlan.findOne = origHooks.UserPlanFindOne;
      UserPlan.findById = origHooks.UserPlanFindById;
      Transaction.create = origHooks.TransactionCreate;
      Transaction.findOne = origHooks.TransactionFindOne;
      DailyEarning.findOne = origHooks.DailyEarningFindOne;
      DailyEarning.create = origHooks.DailyEarningCreate;
      DailyEarning.findOneAndUpdate = origHooks.DailyEarningFindOneAndUpdate;
      DailyEarning.countDocuments = origHooks.DailyEarningCountDocuments;
      WebhookEvent.create = origHooks.WebhookEventCreate;
      WebhookEvent.findOne = origHooks.WebhookEventFindOne;
      WebhookEvent.find = origHooks.WebhookEventFind;
      WebhookEvent.findOneAndUpdate = origHooks.WebhookEventFindOneAndUpdate;
      WebhookEvent.updateOne = origHooks.WebhookEventUpdateOne;
      ReferralReward.create = origHooks.ReferralRewardCreate;
      AuditLog.create = origHooks.AuditLogCreate;
      Withdrawal.create = origHooks.WithdrawalCreate;
      Withdrawal.findOne = origHooks.WithdrawalFindOne;
      Withdrawal.findById = origHooks.WithdrawalFindById;
      Withdrawal.findOneAndUpdate = origHooks.WithdrawalFindOneAndUpdate;
      Withdrawal.updateOne = origHooks.WithdrawalUpdateOne;
      setRazorpayInstance(origHooks.rzpInstance);

      for (const k of Object.keys(process.env)) {
        if (!(k in savedEnv)) delete process.env[k];
      }
      Object.assign(process.env, savedEnv);
    });

    beforeEach(() => {
      orderSeq = 0;
      users = new Map();
      wallets = new Map();
      deposits = new Map();
      payments = new Map();
      plans = new Map();
      userPlans = new Map();
      transactions = [];
      dailyEarnings = [];
      webhookEvents = new Map();
      referralRewards = [];

      delete process.env.FINANCIAL_OPERATIONS_ENABLED;
      Object.assign(process.env, BASE_STAGING_ENV);

      users.set(String(referrerId), {
        _id: referrerId,
        name: 'Referrer User',
        email: 'ref@test.in',
        isActive: true,
        referralCode: 'TXMREF11',
      });
      users.set(String(userId), {
        _id: userId,
        name: 'Staging Tester',
        email: 'stg@test.in',
        isActive: true,
        referredBy: referrerId,
        referralRewardStatus: 'PENDING',
      });

      plans.set(String(planId), {
        _id: planId,
        name: 'Starter Plan',
        price: 500,
        durationDays: 30,
        dailyRoiRate: 0.02,
        isActive: true,
      });

      const rzpOrders = new Map();
      setRazorpayInstance({
        orders: {
          create: async ({ amount, currency, receipt, notes = {} }) => {
            orderSeq += 1;
            const ord = {
              id: `order_rzp_test_${orderSeq}`,
              amount,
              currency,
              receipt,
              notes,
              status: 'created',
            };
            rzpOrders.set(ord.id, ord);
            return ord;
          },
          all: async () => ({ entity: 'collection', count: 0, items: [] }),
          fetch: async (orderId) =>
            rzpOrders.get(orderId) || { id: orderId, status: 'paid', currency: 'INR' },
          fetchPayments: async (orderId) => {
            const ord = rzpOrders.get(orderId);
            const dep = Array.from(deposits.values()).find((d) => d.orderId === orderId);
            const pay = Array.from(payments.values()).find((p) => p.orderId === orderId);
            const rec = dep || pay;
            if (!ord && !rec) return { entity: 'collection', count: 0, items: [] };
            return {
              entity: 'collection',
              count: 1,
              items: [
                {
                  id: rec?.paymentId || `pay_stg_${orderId}`,
                  order_id: orderId,
                  amount: ord?.amount ?? Math.round((rec?.amount || 0) * 100),
                  currency: rec?.currency || ord?.currency || 'INR',
                  notes: ord?.notes || { userId: String(rec?.user || userId) },
                  status: 'captured',
                  captured: true,
                  amount_refunded: 0,
                },
              ],
            };
          },
        },
        payments: {
          fetch: async (paymentId) => {
            const matchedDep = Array.from(deposits.values()).find((d) => d.paymentId === paymentId);
            const matchedPay = Array.from(payments.values()).find((p) => p.paymentId === paymentId);
            const fallbackRec = paymentId.includes('plan')
              ? Array.from(payments.values()).pop() || Array.from(deposits.values()).pop()
              : Array.from(deposits.values()).find((d) => ['created', 'pending'].includes(d.status)) ||
                Array.from(deposits.values()).pop() ||
                Array.from(payments.values()).pop();
            const rec = matchedDep || matchedPay || fallbackRec;
            const ord = rec ? rzpOrders.get(rec.orderId) : Array.from(rzpOrders.values()).pop();
            return {
              id: paymentId,
              order_id: rec?.orderId || ord?.id || '',
              amount: ord?.amount ?? Math.round((rec?.amount || 0) * 100),
              currency: rec?.currency || ord?.currency || 'INR',
              notes: ord?.notes || { userId: String(rec?.user || userId) },
              status: 'captured',
              captured: true,
              amount_refunded: 0,
            };
          },
        },
      });

      User.findById = (id) => {
        const u = users.get(String(id)) || null;
        return { select: () => Promise.resolve(u) };
      };
      User.updateOne = async ({ _id }, update) => {
        const u = users.get(String(_id));
        if (u && update?.$set) Object.assign(u, update.$set);
        return { acknowledged: true };
      };

      Wallet.findOne = async (q) => wallets.get(String(q.user)) || null;
      Wallet.create = async (doc) => {
        const w = { _id: new mongoose.Types.ObjectId(), processedOperations: [], ...doc };
        wallets.set(String(doc.user), w);
        return w;
      };
      Wallet.findOneAndUpdate = async (filter, update) => {
        const w = wallets.get(String(filter.user));
        if (!w) return null;
        if ('isTest' in filter) {
          if (typeof filter.isTest === 'boolean' && w.isTest !== filter.isTest) return null;
          if (filter.isTest?.$ne === true && w.isTest === true) return null;
        }
        if (filter.balance?.$gte !== undefined && w.balance < filter.balance.$gte) return null;
        if (filter.processedOperations?.$ne && w.processedOperations.includes(filter.processedOperations.$ne)) {
          return null;
        }
        if (update.$inc?.balance !== undefined) w.balance += update.$inc.balance;
        if (update.$inc?.referralIncome !== undefined) w.referralIncome += update.$inc.referralIncome;
        if (update.$inc?.planIncome !== undefined) w.planIncome += update.$inc.planIncome;
        if (update.$addToSet?.processedOperations) {
          w.processedOperations.push(update.$addToSet.processedOperations);
        }
        wallets.set(String(w.user), w);
        return { ...w };
      };

      Deposit.create = async (doc) => {
        if (doc.idempotencyKey) {
          for (const d of deposits.values()) {
            if (String(d.user) === String(doc.user) && d.idempotencyKey === doc.idempotencyKey) {
              const e = new Error('E11000 duplicate idempotencyKey');
              e.code = 11000;
              throw e;
            }
          }
        }
        const d = {
          _id: new mongoose.Types.ObjectId(),
          ...doc,
          save: async function () {
            deposits.set(String(this._id), this);
            return this;
          },
        };
        deposits.set(String(d._id), d);
        return d;
      };
      Deposit.findOne = async (q) => {
        for (const d of deposits.values()) {
          if (q.user && String(d.user) !== String(q.user)) continue;
          if (q.idempotencyKey && d.idempotencyKey !== q.idempotencyKey) continue;
          if (q.depositReference && d.depositReference !== q.depositReference) continue;
          if (q.orderId && d.orderId !== q.orderId) continue;
          if (q._id?.$ne && String(d._id) === String(q._id.$ne)) continue;
          if (q.paymentId && d.paymentId !== q.paymentId) continue;
          return d;
        }
        return null;
      };
      Deposit.findById = async (id) => deposits.get(String(id)) || null;
      Deposit.findOneAndUpdate = async (filter, update) => {
        const d = deposits.get(String(filter._id));
        if (!d) return null;
        if (filter.status?.$in && !filter.status.$in.includes(d.status)) return null;
        if ('reservationToken' in filter && (d.reservationToken ?? null) !== filter.reservationToken) {
          return null;
        }
        if (update.$set) {
          for (const [k, v] of Object.entries(update.$set)) {
            if (k.startsWith('metadata.')) d.metadata = { ...d.metadata, [k.slice(9)]: v };
            else d[k] = v;
          }
        }
        deposits.set(String(d._id), d);
        return { ...d };
      };
      Deposit.updateOne = async ({ _id }, update) => {
        const d = deposits.get(String(_id));
        if (d && update?.$set) {
          for (const [k, v] of Object.entries(update.$set)) {
            if (k.startsWith('metadata.')) d.metadata = { ...d.metadata, [k.slice(9)]: v };
            else d[k] = v;
          }
        }
        return { acknowledged: true };
      };

      Payment.create = async (doc) => {
        const p = {
          _id: new mongoose.Types.ObjectId(),
          ...doc,
          save: async function () {
            payments.set(String(this._id), this);
            return this;
          },
        };
        payments.set(String(p._id), p);
        return p;
      };
      Payment.findOne = (q) => {
        let found = null;
        for (const p of payments.values()) {
          if (q.orderId && p.orderId !== q.orderId) continue;
          found = p;
          break;
        }
        const wrap = Promise.resolve(found);
        wrap.populate = async () => {
          if (found && found.plan && !found.plan.durationDays) {
            found.plan = plans.get(String(found.plan)) || found.plan;
          }
          return found;
        };
        return wrap;
      };

      Plan.findOne = async (q) => plans.get(String(q._id)) || null;
      Plan.findById = async (id) => plans.get(String(id)) || null;

      UserPlan.create = async (doc) => {
        const item = Array.isArray(doc) ? doc[0] : doc;
        const up = { _id: new mongoose.Types.ObjectId(), ...item };
        userPlans.set(String(up._id), up);
        return Array.isArray(doc) ? [up] : up;
      };
      UserPlan.findOne = async (q) => {
        for (const up of userPlans.values()) {
          if (q.user && String(up.user) !== String(q.user)) continue;
          if (q.idempotencyKey && up.idempotencyKey !== q.idempotencyKey) continue;
          return up;
        }
        return null;
      };
      UserPlan.findById = async (id) => userPlans.get(String(id)) || null;

      Transaction.create = async (doc) => {
        const item = Array.isArray(doc) ? doc[0] : doc;
        if (transactions.some((t) => item.reference && t.reference === item.reference)) {
          const e = new Error('E11000 duplicate reference');
          e.code = 11000;
          throw e;
        }
        const tx = { _id: new mongoose.Types.ObjectId(), ...item };
        transactions.push(tx);
        return Array.isArray(doc) ? [tx] : tx;
      };
      Transaction.findOne = async (q) =>
        transactions.find((t) => !q.reference || t.reference === q.reference) || null;

      DailyEarning.countDocuments = async () => 0;
      DailyEarning.findOne = async (q) =>
        dailyEarnings.find((de) => String(de.userPlan) === String(q.userPlan) && de.earningDate === q.earningDate) ||
        null;
      DailyEarning.create = async (doc) => {
        const item = { _id: new mongoose.Types.ObjectId(), ...doc };
        dailyEarnings.push(item);
        return item;
      };
      DailyEarning.findOneAndUpdate = async (filter, update) => {
        const de = dailyEarnings.find((item) => String(item._id) === String(filter._id));
        if (!de) return null;
        if (update.$set) Object.assign(de, update.$set);
        return de;
      };

      WebhookEvent.create = async (doc) => {
        const key = `${doc.provider}:${doc.eventId}`;
        if (webhookEvents.has(key)) {
          const e = new Error('E11000 duplicate event');
          e.code = 11000;
          throw e;
        }
        const evt = { _id: new mongoose.Types.ObjectId(), ...doc };
        webhookEvents.set(key, evt);
        return evt;
      };
      WebhookEvent.find = () => ({
        sort: () => ({
          limit: async () =>
            [...webhookEvents.values()].filter(
              (e) =>
                ['processing', 'failed'].includes(e.status) &&
                new Date(e.lastReceivedAt).getTime() < Date.now() - 60000
            ),
        }),
      });
      WebhookEvent.findOne = async (q) => webhookEvents.get(`${q.provider}:${q.eventId}`) || null;
      WebhookEvent.findOneAndUpdate = async (q, update) => {
        const evt = q._id
          ? [...webhookEvents.values()].find((e) => String(e._id) === String(q._id))
          : webhookEvents.get(`${q.provider}:${q.eventId}`);
        if (!evt || (q.status && evt.status !== q.status)) return null;
        if (update.$set) Object.assign(evt, update.$set);
        if (update.$inc?.attempts) evt.attempts = (evt.attempts || 0) + update.$inc.attempts;
        return evt;
      };
      WebhookEvent.updateOne = async (q, update) => {
        const evt = q._id
          ? [...webhookEvents.values()].find((e) => String(e._id) === String(q._id))
          : webhookEvents.get(`${q.provider}:${q.eventId}`);
        if (evt && update?.$set) Object.assign(evt, update.$set);
        return { acknowledged: true };
      };

      ReferralReward.create = async (doc) => {
        const item = Array.isArray(doc) ? doc[0] : doc;
        const r = {
          _id: new mongoose.Types.ObjectId(),
          ...item,
          save: async function () {
            return this;
          },
        };
        referralRewards.push(r);
        return Array.isArray(doc) ? [r] : r;
      };
      AuditLog.create = async (doc) => doc;
    });

    it('9. Prevents test/staging records from crediting live wallets and rejects live keys in staging', async () => {
      process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
      // Staging rejects rzp_live_ at service level too
      process.env.RAZORPAY_KEY_ID = BASE_PROD_ENV.RAZORPAY_KEY_ID;
      await assert.rejects(
        () => createDepositIntent(userId, { amount: 500, provider: 'razorpay', idempotencyKey: 'live_key_stg' }),
        (err) => err.statusCode === 403
      );
      await assert.rejects(
        () => createPaymentOrder(userId, planId),
        (err) => err.statusCode === 403
      );

      // Live production blocks Razorpay test deposit even if isTest=false (provenance gatewayMode='test')
      Object.assign(process.env, BASE_PROD_ENV);
      delete process.env.APP_ENV;
      wallets.set(String(userId), {
        _id: new mongoose.Types.ObjectId(),
        user: userId,
        balance: 0,
        isTest: false,
        environment: 'production',
        processedOperations: [],
      });
      const testProvenanceDeposit = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 500,
        currency: 'INR',
        depositReference: 'DEP-STG-LEAK-01',
        provider: 'razorpay',
        orderId: 'order_stg_leak_01',
        status: 'created',
        isTest: false,
        gatewayMode: 'test',
        environment: 'staging',
      });

      await assert.rejects(
        () => processDepositCredit({ deposit: testProvenanceDeposit, paymentId: 'pay_leak_01' }),
        (err) => err.statusCode === 403 && err.code === 'ERR_PRODUCTION_BLOCKED'
      );
      assert.strictEqual(wallets.get(String(userId)).balance, 0);

      // Even in staging runtime, a live wallet (isTest: false) cannot accept a staging test deposit
      Object.assign(process.env, BASE_STAGING_ENV);
      const stgDeposit = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 500,
        currency: 'INR',
        depositReference: 'DEP-STG-TO-LIVE-WALLET-02',
        provider: 'razorpay',
        orderId: 'order_stg_to_live_02',
        status: 'created',
        isTest: true,
        gatewayMode: 'test',
        environment: 'staging',
      });
      await assert.rejects(
        () => processDepositCredit({ deposit: stgDeposit, paymentId: 'pay_stg_to_live_02' }),
        (err) => err.statusCode === 403 && err.code === 'ERR_PRODUCTION_BLOCKED'
      );
      assert.strictEqual(wallets.get(String(userId)).balance, 0);

      // Production rejects webhook & stale reconciliation for test Payment
      Object.assign(process.env, BASE_PROD_ENV);
      delete process.env.APP_ENV;
      const testPlanPay = await Payment.create({
        user: userId,
        plan: planId,
        gateway: 'razorpay',
        orderId: 'order_test_plan_leak',
        amount: 500,
        amountInPaise: 50000,
        currency: 'INR',
        status: 'created',
        isTest: true,
        gatewayMode: 'test',
        environment: 'staging',
      });
      await assert.rejects(
        () =>
          verifyPayment(userId, {
            orderId: testPlanPay.orderId,
            paymentId: 'pay_test_plan_leak',
            signature: signPayment(testPlanPay.orderId, 'pay_test_plan_leak'),
          }),
        (err) => err.statusCode === 403 && err.code === 'ERR_PRODUCTION_BLOCKED'
      );
      // Seed a stale WebhookEvent for the test plan payment and verify production reconciler quarantines it
      await WebhookEvent.create({
        provider: 'razorpay',
        eventId: 'evt_stale_test_leak_01',
        eventType: 'payment.captured',
        orderId: testPlanPay.orderId,
        paymentId: 'pay_test_plan_leak',
        status: 'processing',
        attempts: 1,
        lastReceivedAt: new Date(Date.now() - 120000),
      });
      const staleRec = await runStaleWebhookReconciliationBatch();
      assert.strictEqual(staleRec.success, true);
      const evtAfter = await WebhookEvent.findOne({
        provider: 'razorpay',
        eventId: 'evt_stale_test_leak_01',
      });
      assert.strictEqual(evtAfter.status, 'quarantined');
      assert.strictEqual(testPlanPay.userPlan, undefined);
    });

    it('10 & 12. Allows staging Razorpay Test Mode flows on isolated staging wallets while preserving idempotency and concurrency', async () => {
      Object.assign(process.env, BASE_STAGING_ENV);
      process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';

      // Create isolated staging wallets for user and referrer
      const userWallet = await createWalletForUser(userId);
      const refWallet = await createWalletForUser(referrerId);
      assert.strictEqual(userWallet.isTest, true);
      assert.strictEqual(userWallet.environment, 'staging');
      assert.strictEqual(refWallet.isTest, true);

      // Create deposit intent with idempotency in staging Razorpay Test Mode
      const [intentA, intentB] = await Promise.all([
        createDepositIntent(userId, {
          amount: 600,
          provider: 'razorpay',
          idempotencyKey: 'stg_deposit_idem_01',
        }),
        createDepositIntent(userId, {
          amount: 600,
          provider: 'razorpay',
          idempotencyKey: 'stg_deposit_idem_01',
        }),
      ]);
      assert.strictEqual(intentA.orderId, intentB.orderId);
      assert.strictEqual(intentA.isTest, true);

      const storedDep = await Deposit.findOne({ depositReference: intentA.depositReference });
      assert.strictEqual(storedDep.isTest, true);
      assert.strictEqual(storedDep.gatewayMode, 'test');
      assert.strictEqual(storedDep.environment, 'staging');

      // Concurrent verifyDeposit + webhook credits isolated staging wallet strictly once
      const paymentId = 'pay_stg_concurrent_01';
      const sig = signPayment(intentA.orderId, paymentId);
      const whPayload = {
        id: 'evt_stg_concurrent_01',
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: paymentId,
              order_id: intentA.orderId,
              amount: 60000,
              currency: 'INR',
              status: 'captured',
              captured: true,
            },
          },
        },
      };
      const rawWh = Buffer.from(JSON.stringify(whPayload));

      await Promise.all([
        verifyDeposit(userId, {
          depositReference: intentA.depositReference,
          orderId: intentA.orderId,
          paymentId,
          signature: sig,
        }),
        handleWebhookEvent(rawWh, signWebhook(rawWh), whPayload, {
          eventId: whPayload.id,
        }),
      ]);

      assert.strictEqual(wallets.get(String(userId)).balance, 600);
      assert.strictEqual(transactions.length, 1);
      assert.strictEqual(transactions[0].isTest, true);
      assert.strictEqual(transactions[0].environment, 'staging');

      // Staging wallet purchasePlan + daily earnings accrual work end-to-end with test provenance
      const purchaseRes = await purchasePlan(userId, planId, { idempotencyKey: 'stg_plan_buy_01' });
      assert.strictEqual(purchaseRes.userPlan.isTest, true);
      assert.strictEqual(purchaseRes.userPlan.environment, 'staging');
      assert.strictEqual(wallets.get(String(userId)).balance, 100);

      const earningDay = new Date(new Date(purchaseRes.userPlan.startDate).getTime() + 24 * 60 * 60 * 1000);
      const earningRes = await processDailyEarningForSubscription(purchaseRes.userPlan, {
        earningDate: earningDay.toISOString().slice(0, 10),
        now: earningDay,
      });
      assert.strictEqual(earningRes.status, 'posted');
      assert.strictEqual(dailyEarnings[0].isTest, true);
      assert.strictEqual(dailyEarnings[0].environment, 'staging');
      assert.strictEqual(wallets.get(String(userId)).balance, 110);

      // Staging Razorpay plan purchase order + verify activates UserPlan and credits staging referrer wallet
      const orderData = await createPaymentOrder(userId, planId);
      const planPay = await Payment.findOne({ orderId: orderData.orderId });
      assert.strictEqual(planPay.isTest, true);
      assert.strictEqual(planPay.gatewayMode, 'test');
      assert.strictEqual(planPay.environment, 'staging');

      const verifyRes = await verifyPayment(userId, {
        orderId: orderData.orderId,
        paymentId: 'pay_stg_plan_01',
        signature: signPayment(orderData.orderId, 'pay_stg_plan_01'),
      });
      assert.strictEqual(verifyRes.success, true);
      assert.strictEqual(verifyRes.userPlan.isTest, true);
      assert.strictEqual(referralRewards.length, 1);
      assert.strictEqual(referralRewards[0].isTest, true);
      assert.strictEqual(referralRewards[0].environment, 'staging');
      assert.strictEqual(wallets.get(String(referrerId)).balance, 150);
    });

    it('13. Rejects invalid scheduler/financial flags and malformed MongoDB URIs fail-closed (M-2 & M-3)', () => {
      assert.strictEqual(isSchedulerEnabled('DAILY_EARNINGS_SCHEDULER_ENABLED', { NODE_ENV: 'production', DAILY_EARNINGS_SCHEDULER_ENABLED: 'invalid' }), false);
      assert.strictEqual(isFinancialOperationsEnabled({ NODE_ENV: 'production' }), false);
      assert.strictEqual(isFinancialOperationsEnabled({ NODE_ENV: 'production', FINANCIAL_OPERATIONS_ENABLED: 'yes' }), false);
      assert.strictEqual(isFinancialOperationsEnabled({ NODE_ENV: 'production', FINANCIAL_OPERATIONS_ENABLED: 'true' }), true);

      assert.throws(
        () =>
          validateProductionEnv({
            ...BASE_PROD_ENV,
            DAILY_EARNINGS_SCHEDULER_ENABLED: 'maybe',
          }),
        (err) => err.code === 'ERR_ENV_INVALID' && err.message.includes('ERR_SCHEDULER_FLAG_INVALID')
      );

      assert.throws(
        () =>
          validateProductionEnv({
            ...BASE_PROD_ENV,
            FINANCIAL_OPERATIONS_ENABLED: 'enabled',
          }),
        (err) =>
          err.code === 'ERR_ENV_INVALID' && err.message.includes('ERR_FINANCIAL_OPERATIONS_FLAG_INVALID')
      );

      for (const badUri of [
        'mongodb+srv://user@pass@cluster.mongodb.net/minetrades_prod',
        'mongodb+srv://user:pass@cluster.mongodb.net/a/b',
        'mongodb+srv://user:pass@cluster.mongodb.net/minetrades prod',
        'mongodb+srv://cluster.mongodb.net',
      ]) {
        assert.strictEqual(extractMongoDbName(badUri), '');
        assert.throws(
          () => validateProductionEnv({ ...BASE_PROD_ENV, MONGODB_URI: badUri }),
          (err) => err.code === 'ERR_ENV_INVALID' && err.message.includes('ERR_MONGODB_URI_INVALID')
        );
      }
    });

    it('14. Blocks and quarantines historical sandbox, ambiguous, and contradictory records across all money & referral paths (C-1, H-2, L-2)', async () => {
      Object.assign(process.env, BASE_PROD_ENV);
      delete process.env.APP_ENV;
      process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';

      wallets.set(String(userId), {
        _id: new mongoose.Types.ObjectId(),
        user: userId,
        balance: 0,
        isTest: false,
        environment: 'production',
        processedOperations: [],
      });
      wallets.set(String(referrerId), {
        _id: new mongoose.Types.ObjectId(),
        user: referrerId,
        balance: 0,
        isTest: false,
        environment: 'production',
        processedOperations: [],
      });

      const histSandboxDep = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 500,
        currency: 'INR',
        depositReference: 'DEP-HIST-SANDBOX-01',
        provider: 'razorpay',
        orderId: 'order_hist_sandbox_01',
        status: 'created',
        isTest: false,
        metadata: { notes: { environment: 'development' } },
      });
      assert.strictEqual(
        classifyFinancialRecordProvenance(histSandboxDep, { kind: 'deposit' }),
        FINANCIAL_PROVENANCE.VERIFIED_SANDBOX
      );

      const ambiguousDep = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 500,
        currency: 'INR',
        depositReference: 'DEP-AMBIGUOUS-01',
        provider: 'razorpay',
        orderId: 'order_ambiguous_01',
        status: 'pending',
        isTest: false,
        metadata: {},
      });
      assert.strictEqual(
        classifyFinancialRecordProvenance(ambiguousDep, { kind: 'deposit' }),
        FINANCIAL_PROVENANCE.AMBIGUOUS
      );

      const contradictoryBank = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 500,
        currency: 'INR',
        depositReference: 'DEP-CONTRA-BANK-01',
        provider: 'bank_transfer',
        status: 'PENDING_VERIFICATION',
        utr: 'UTRCON000011',
        isTest: true,
        environment: 'production',
      });
      assert.strictEqual(
        classifyFinancialRecordProvenance(contradictoryBank, { kind: 'deposit' }),
        FINANCIAL_PROVENANCE.CONTRADICTORY
      );

      await assert.rejects(
        () =>
          verifyDeposit(userId, {
            depositReference: histSandboxDep.depositReference,
            orderId: histSandboxDep.orderId,
            paymentId: 'pay_hist_01',
            signature: signPayment(histSandboxDep.orderId, 'pay_hist_01'),
          }),
        (err) => err.statusCode === 403 && err.code === 'ERR_PRODUCTION_BLOCKED'
      );
      await assert.rejects(
        () => reconcileDepositRecord(ambiguousDep.depositReference),
        (err) => err.statusCode === 403 && err.code === 'ERR_PROVENANCE_AMBIGUOUS'
      );
      await assert.rejects(
        () =>
          approveDepositAdmin(new mongoose.Types.ObjectId(), contradictoryBank._id, {
            bankStatementRef: 'STMT-CON-991100',
            verifiedAmount: 500,
          }),
        (err) => err.statusCode === 403 && err.code === 'ERR_PROVENANCE_CONTRADICTORY'
      );

      const completedHist = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 300,
        currency: 'INR',
        depositReference: 'DEP-HIST-COMPLETED-01',
        provider: 'razorpay',
        orderId: 'order_hist_completed_01',
        status: 'completed',
        isTest: false,
        metadata: {},
      });
      await Transaction.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        type: 'credit',
        amount: 300,
        status: 'completed',
        reference: completedHist.depositReference,
        balanceBefore: 0,
        balanceAfter: 300,
      });
      const quarantinedMissingPidRes = await reconcileDepositRecord(completedHist.depositReference);
      assert.strictEqual(quarantinedMissingPidRes.status, 'uncertain');
      assert.strictEqual(quarantinedMissingPidRes.quarantined, true);
      assert.strictEqual(quarantinedMissingPidRes.anomaly, 'COMPLETED_DEPOSIT_MISSING_PAYMENT_ID');

      const completedHistWithPid = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 300,
        currency: 'INR',
        depositReference: 'DEP-HIST-COMPLETED-WITH-PID-01',
        provider: 'razorpay',
        orderId: 'order_hist_completed_pid_01',
        paymentId: 'pay_hist_completed_legit_01',
        status: 'completed',
        isTest: false,
        metadata: {},
      });
      await Transaction.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        type: 'credit',
        amount: 300,
        status: 'completed',
        reference: completedHistWithPid.depositReference,
        balanceBefore: 0,
        balanceAfter: 300,
      });
      const consistentRes = await reconcileDepositRecord(completedHistWithPid.depositReference);
      assert.strictEqual(consistentRes.status, 'consistent');

      const ambiguousPay = await Payment.create({
        user: userId,
        plan: planId,
        gateway: 'razorpay',
        orderId: 'order_hist_ambig_pay_01',
        amount: 500,
        amountInPaise: 50000,
        currency: 'INR',
        status: 'created',
        isTest: false,
        metadata: { notes: { environment: 'test' } },
      });
      await assert.rejects(
        () =>
          verifyPayment(userId, {
            orderId: ambiguousPay.orderId,
            paymentId: 'pay_hist_pay_01',
            signature: signPayment(ambiguousPay.orderId, 'pay_hist_pay_01'),
          }),
        (err) => err.statusCode === 403 && err.code === 'ERR_PRODUCTION_BLOCKED'
      );
      const whPayload = {
        id: 'evt_hist_sandbox_01',
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_hist_pay_01',
              order_id: ambiguousPay.orderId,
              amount: 50000,
              currency: 'INR',
            },
          },
        },
      };
      const rawWh = Buffer.from(JSON.stringify(whPayload));
      const whRes = await handleWebhookEvent(rawWh, signWebhook(rawWh), whPayload, {
        eventId: whPayload.id,
      });
      assert.strictEqual(whRes.status, 'rejected');

      const refResult = await processReferralRewardForPlanPurchase({ payment: ambiguousPay });
      assert.strictEqual(refResult, null);
      assert.strictEqual(wallets.get(String(referrerId)).balance, 0);
      assert.strictEqual(wallets.get(String(userId)).balance, 0);
    });

    it('15 & 16. Enforces withdrawal environment isolation (H-1) and rejects mismatched daily-earning wallets without creating PENDING rows (M-1)', async () => {
      Object.assign(process.env, BASE_PROD_ENV);
      delete process.env.APP_ENV;
      process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
      process.env.BANK_TRANSFER_ENABLED = 'true';
      process.env.MANUAL_WITHDRAWAL_ENABLED = 'true';

      const withdrawalStore = new Map();
      Withdrawal.create = async (doc) => {
        const item = Array.isArray(doc) ? doc[0] : doc;
        const w = { _id: new mongoose.Types.ObjectId(), ...item, save: async () => w };
        withdrawalStore.set(String(w._id), w);
        return Array.isArray(doc) ? [w] : w;
      };
      Withdrawal.findById = (id) => {
        const doc = withdrawalStore.get(String(id)) || null;
        const wrap = Promise.resolve(doc);
        wrap.populate = async () => doc;
        return wrap;
      };
      Withdrawal.findOne = async (q) => {
        for (const w of withdrawalStore.values()) {
          if (q._id && String(w._id) !== String(q._id)) continue;
          if (q.user && String(w.user) !== String(q.user)) continue;
          if (q.idempotencyKey && w.idempotencyKey !== q.idempotencyKey) continue;
          if (q.withdrawalReference && w.withdrawalReference !== q.withdrawalReference) continue;
          return w;
        }
        return null;
      };
      Withdrawal.findOneAndUpdate = async (q, update) => {
        const w = withdrawalStore.get(String(q._id));
        if (!w) return null;
        if (update.$set) Object.assign(w, update.$set);
        return w;
      };
      Withdrawal.updateOne = async () => ({ acknowledged: true });

      const prodWalletId = new mongoose.Types.ObjectId();
      wallets.set(String(userId), {
        _id: prodWalletId,
        user: userId,
        balance: 2000,
        isTest: false,
        environment: 'production',
        processedOperations: [],
      });

      const adminId = new mongoose.Types.ObjectId();
      const stagingWithdrawal = await Withdrawal.create({
        user: userId,
        wallet: prodWalletId,
        amount: 300,
        currency: 'INR',
        withdrawalReference: 'WTH-STG-BOUNDARY-01',
        status: 'APPROVED',
        refundIssued: false,
        isTest: true,
        environment: 'staging',
        utr: 'UTRWTH000011',
        metadata: { reconciliationRequiresManualReview: true },
      });

      await assert.rejects(
        () => revealWithdrawalPayoutAdmin(adminId, stagingWithdrawal._id),
        (err) => err.statusCode === 403
      );
      await assert.rejects(
        () => processWithdrawalAdmin(adminId, stagingWithdrawal._id, { utr: 'UTRPROC112233' }),
        (err) => err.statusCode === 403
      );
      await assert.rejects(
        () => approveWithdrawalAdmin(adminId, stagingWithdrawal._id),
        (err) => err.statusCode === 403
      );
      await assert.rejects(
        () => rejectWithdrawalAdmin(adminId, stagingWithdrawal._id, 'Cross environment block check'),
        (err) => err.statusCode === 403
      );
      await assert.rejects(
        () => cancelWithdrawalRequest(userId, stagingWithdrawal._id),
        (err) => err.statusCode === 403
      );
      await assert.rejects(
        () => reconcileWithdrawalRefund(stagingWithdrawal._id),
        (err) => err.statusCode === 403
      );
      await assert.rejects(
        () =>
          resolveQuarantinedWithdrawalAdmin(adminId, stagingWithdrawal._id, {
            decision: 'APPLY_MISSING_CREDIT',
            reason: 'Verify boundary guard',
          }),
        (err) => err.statusCode === 403
      );

      wallets.set(String(userId), {
        _id: prodWalletId,
        user: userId,
        balance: 0,
        isTest: true,
        environment: 'staging',
        processedOperations: [],
      });
      await assert.rejects(
        () =>
          processDailyEarningForSubscription(
            {
              _id: new mongoose.Types.ObjectId(),
              user: userId,
              price: 500,
              dailyRoiRate: 2,
              durationDays: 10,
              startDate: new Date('2026-12-01T00:00:00Z'),
              endDate: new Date('2026-12-30T00:00:00Z'),
              status: 'active',
              isTest: false,
              environment: 'production',
            },
            { earningDate: '2026-12-08', now: new Date('2026-12-08T10:00:00Z') }
          ),
        /cannot accrue daily earnings in production/
      );
      assert.strictEqual(dailyEarnings.length, 0);
    });

    it('17. Enforces fail-closed FINANCIAL_OPERATIONS_ENABLED=false in production while preserving replays & refunds', async () => {
      Object.assign(process.env, BASE_PROD_ENV);
      delete process.env.APP_ENV;
      delete process.env.FINANCIAL_OPERATIONS_ENABLED;
      process.env.BANK_TRANSFER_ENABLED = 'true';
      process.env.BANK_DEPOSIT_ENABLED = 'true';
      process.env.MANUAL_WITHDRAWAL_ENABLED = 'true';
      process.env.BUSINESS_ACCOUNT_NAME = 'Minetrades';
      process.env.BUSINESS_BANK_NAME = 'HDFC';
      process.env.BUSINESS_ACCOUNT_NUMBER = '50200012345678';
      process.env.BUSINESS_ACCOUNT_IFSC = 'HDFC0001234';

      const prodWalletId = new mongoose.Types.ObjectId();
      wallets.set(String(userId), {
        _id: prodWalletId,
        user: userId,
        balance: 5000,
        isTest: false,
        environment: 'production',
        processedOperations: [],
      });

      const payCfg = getPaymentConfig();
      const bankCfg = getBankTransferConfig();
      assert.strictEqual(payCfg.isConfigured, false);
      assert.strictEqual(payCfg.financialOperationsEnabled, false);
      assert.strictEqual(payCfg.unavailableReason, 'FINANCIAL_OPERATIONS_DISABLED');
      assert.strictEqual(bankCfg.financialOperationsEnabled, false);
      assert.strictEqual(bankCfg.bankDepositEnabled, false);
      assert.strictEqual(bankCfg.manualWithdrawalEnabled, false);
      assert.strictEqual(bankCfg.unavailableReason, 'FINANCIAL_OPERATIONS_DISABLED');

      await assert.rejects(
        () =>
          createDepositIntent(userId, {
            amount: 500,
            provider: 'razorpay',
            idempotencyKey: 'paused_dep_new',
          }),
        (err) => err.statusCode === 503 && err.code === 'ERR_FINANCIAL_OPERATIONS_DISABLED'
      );
      await assert.rejects(
        () =>
          submitBankDepositRequest(userId, {
            amount: 500,
            utr: 'UTRPAUSE112233',
            paymentDate: new Date().toISOString(),
            payerName: 'Test User',
          }),
        (err) => err.statusCode === 503 && err.code === 'ERR_FINANCIAL_OPERATIONS_DISABLED'
      );
      await assert.rejects(
        () => createPaymentOrder(userId, planId),
        (err) => err.statusCode === 503 && err.code === 'ERR_FINANCIAL_OPERATIONS_DISABLED'
      );
      await assert.rejects(
        () => purchasePlan(userId, planId, { idempotencyKey: 'paused_plan_new' }),
        (err) => err.statusCode === 503 && err.code === 'ERR_FINANCIAL_OPERATIONS_DISABLED'
      );
      await assert.rejects(
        () =>
          createWithdrawalRequest(userId, {
            amount: 500,
            payoutMethod: 'upi',
            payoutDetails: { upiId: 'user@okaxis' },
            idempotencyKey: 'paused_wth_new',
          }),
        (err) => err.statusCode === 503 && err.code === 'ERR_FINANCIAL_OPERATIONS_DISABLED'
      );

      await Deposit.create({
        user: userId,
        wallet: prodWalletId,
        amount: 500,
        currency: 'INR',
        depositReference: 'DEP-EXISTING-REPLAY-01',
        provider: 'razorpay',
        orderId: 'order_existing_replay_01',
        status: 'created',
        idempotencyKey: 'existing_dep_key_01',
        isTest: false,
        gatewayMode: 'live',
        environment: 'production',
      });
      const replayRes = await createDepositIntent(userId, {
        amount: 500,
        provider: 'razorpay',
        idempotencyKey: 'existing_dep_key_01',
      });
      assert.strictEqual(replayRes.isIdempotent, true);

      const withdrawalStore = new Map();
      Withdrawal.create = async (doc) => {
        const item = Array.isArray(doc) ? doc[0] : doc;
        const w = { _id: new mongoose.Types.ObjectId(), ...item, save: async () => w };
        withdrawalStore.set(String(w._id), w);
        return Array.isArray(doc) ? [w] : w;
      };
      Withdrawal.findOne = async (q) => {
        for (const w of withdrawalStore.values()) {
          if (q._id && String(w._id) !== String(q._id)) continue;
          if (q.user && String(w.user) !== String(q.user)) continue;
          if (q.idempotencyKey && w.idempotencyKey !== q.idempotencyKey) continue;
          if (q.withdrawalReference && w.withdrawalReference !== q.withdrawalReference) continue;
          return w;
        }
        return null;
      };
      Withdrawal.findById = (id) => {
        const doc = withdrawalStore.get(String(id)) || null;
        const wrap = Promise.resolve(doc);
        wrap.populate = async () => doc;
        return wrap;
      };
      Withdrawal.findOneAndUpdate = async (q, update) => {
        const w = withdrawalStore.get(String(q._id));
        if (!w || w.status !== 'PENDING' || w.refundIssued) return null;
        if (update.$set) Object.assign(w, update.$set);
        return w;
      };
      Withdrawal.updateOne = async () => ({ acknowledged: true });

      const existingPendingWth = await Withdrawal.create({
        user: userId,
        wallet: prodWalletId,
        amount: 400,
        currency: 'INR',
        withdrawalReference: 'WTH-EXISTING-CANCEL-01',
        status: 'PENDING',
        refundIssued: false,
        isTest: false,
        environment: 'production',
      });
      const cancelRes = await cancelWithdrawalRequest(userId, existingPendingWth._id);
      assert.strictEqual(cancelRes.withdrawal.status, 'CANCELLED');
      assert.strictEqual(wallets.get(String(userId)).balance, 5400);

      const existingApprovedWth = await Withdrawal.create({
        user: userId,
        wallet: prodWalletId,
        amount: 400,
        currency: 'INR',
        withdrawalReference: 'WTH-EXISTING-APPROVED-01',
        status: 'APPROVED',
        refundIssued: false,
        isTest: false,
        environment: 'production',
      });
      await assert.rejects(
        () => processWithdrawalAdmin(new mongoose.Types.ObjectId(), existingApprovedWth._id, { utr: 'UTRPAUSE999111' }),
        (err) => err.statusCode === 503 && err.code === 'ERR_FINANCIAL_OPERATIONS_DISABLED'
      );
      await assert.rejects(
        () => completeWithdrawalAdmin(new mongoose.Types.ObjectId(), existingApprovedWth._id, { bankStatementRef: 'STMT-PAUSE-01' }),
        (err) => err.statusCode === 503 && err.code === 'ERR_FINANCIAL_OPERATIONS_DISABLED'
      );
    });
  });
});
