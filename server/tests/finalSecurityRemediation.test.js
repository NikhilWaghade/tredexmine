import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer, MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  HISTORICAL_UTR_REFERENCE_SCOPE,
  planOrApplyIndexMigration,
} from '../scripts/verifyAndMigrateIndexes.js';
import {
  resetIntegrityIndexStatus,
  isIntegrityIndexesReady,
} from '../src/config/db.js';
import {
  validateProductionEnv,
  isFinancialOperationsEnabled,
  isSchedulerEnabled,
} from '../src/config/validateEnv.js';
import { getRazorpayInstance, setRazorpayInstance } from '../src/config/razorpay.js';
import { getPaymentConfig } from '../src/services/paymentService.js';
import {
  startDailyEarningsScheduler,
  stopDailyEarningsScheduler,
  isDailyEarningsSchedulerRunning,
  getDailyEarningsSchedulerState,
  runDailyEarningsBatch,
  processDailyEarningForSubscription,
} from '../src/services/dailyEarningService.js';
import {
  sanitizeTestProcessEnv,
  isDisposableLoopbackMongoUri,
  TEST_DOTENV_DISABLED_PATH,
} from './testPreload.js';
import { buildSanitizedIntegrationChildEnv } from './runIntegrationTests.js';
import { UserPlan } from '../src/models/UserPlan.js';
import { Wallet } from '../src/models/Wallet.js';
import { Transaction } from '../src/models/Transaction.js';
import { DailyEarning } from '../src/models/DailyEarning.js';
import { AuditLog } from '../src/models/AuditLog.js';
import { Deposit } from '../src/models/Deposit.js';
import { GatewayPaymentClaim } from '../src/models/GatewayPaymentClaim.js';
import {
  createDepositIntent,
  verifyDeposit,
  processDepositCredit,
  quarantineHistoricalRecordAudit,
} from '../src/services/walletService.js';
import {
  classifyFinancialRecordProvenance,
  FINANCIAL_PROVENANCE,
} from '../src/config/financialProvenance.js';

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

const ENV_SNAPSHOT = {
  NODE_ENV: process.env.NODE_ENV,
  APP_ENV: process.env.APP_ENV,
  RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
  RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
  RAZORPAY_TEST_MODE_ALLOWED: process.env.RAZORPAY_TEST_MODE_ALLOWED,
  FINANCIAL_OPERATIONS_ENABLED: process.env.FINANCIAL_OPERATIONS_ENABLED,
  DAILY_EARNINGS_SCHEDULER_ENABLED: process.env.DAILY_EARNINGS_SCHEDULER_ENABLED,
};

afterEach(() => {
  stopDailyEarningsScheduler();
  setRazorpayInstance(null);
  resetIntegrityIndexStatus();
  for (const [k, v] of Object.entries(ENV_SNAPSHOT)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('Final Security Remediation & Narrow Index Migration', () => {
  it('enforces database target validation, blocks production test db writes by default, and reports rollback plan cleanly', async () => {
    const mongod = await MongoMemoryServer.create({
      instance: { dbName: 'test' },
      ...BINARY_OPT,
    });
    const conn = await mongoose.createConnection(`${mongod.getUri()}test`, {
      autoIndex: false,
      autoCreate: false,
    }).asPromise();

    try {
      await conn.db.collection('deposits').createIndex({ utr: 1 }, { name: 'utr_1', sparse: true });
      await conn.db
        .collection('transactions')
        .createIndex({ reference: 1 }, { name: 'reference_1', sparse: true });

      // Wrong expectedDbName fails closed immediately
      await assert.rejects(
        () =>
          planOrApplyIndexMigration({
            conn,
            apply: false,
            scope: 'historical_utr_reference',
            expectedDbName: 'minetrades_restore_verify',
          }),
        (err) => err.code === 'ERR_DB_TARGET_MISMATCH'
      );

      // Production target DB 'test' refuses apply without explicit allowProductionApply=true
      await assert.rejects(
        () =>
          planOrApplyIndexMigration({
            conn,
            apply: true,
            confirmed: true,
            scope: 'historical_utr_reference',
            expectedDbName: 'test',
          }),
        (err) => err.code === 'ERR_PRODUCTION_MIGRATION_BLOCKED'
      );

      // Dry-run is strictly read-only, scoped to historical_utr_reference, and schedules createIndex before dropIndex
      const dryRun = await planOrApplyIndexMigration({
        conn,
        apply: false,
        scope: 'historical_utr_reference',
        expectedDbName: 'test',
      });
      assert.strictEqual(dryRun.mode, 'dry-run');
      assert.strictEqual(dryRun.readOnly, true);
      assert.strictEqual(dryRun.scope, 'historical_utr_reference');
      assert.deepStrictEqual(HISTORICAL_UTR_REFERENCE_SCOPE, [
        'deposits.utr',
        'transactions.reference',
      ]);
      assert.strictEqual(dryRun.targetIndexes.length, 2);
      assert.strictEqual(dryRun.databaseTarget.databaseName, 'test');
      assert.strictEqual(dryRun.databaseTarget.matchesExpectedDb, true);
      assert.strictEqual(dryRun.executed.length, 0);
      assert.ok(dryRun.rollbackPlan.length >= 2);

      // Replacement creation appears BEFORE legacy dropIndex per collection
      const depCreateIdx = dryRun.actions.findIndex(
        (a) => a.collection === 'deposits' && a.type === 'createIndex'
      );
      const depDropIdx = dryRun.actions.findIndex(
        (a) => a.collection === 'deposits' && a.type === 'dropIndex' && a.indexName === 'utr_1'
      );
      assert.ok(depCreateIdx !== -1 && depDropIdx !== -1 && depCreateIdx < depDropIdx);
    } finally {
      await conn.close();
      await mongod.stop();
    }
  });

  it('blocks scoped migration when duplicates, sparse null/empty collisions, or malformed values exist, and verifies replacement before legacy drop', async () => {
    const mongod = await MongoMemoryServer.create({
      instance: { dbName: 'minetrades_restore_verify_check' },
      ...BINARY_OPT,
    });
    const conn = await mongoose.createConnection(`${mongod.getUri()}minetrades_restore_verify_check`, {
      autoIndex: false,
      autoCreate: false,
    }).asPromise();

    try {
      await conn.db.collection('deposits').createIndex({ utr: 1 }, { name: 'utr_1', sparse: true });
      await conn.db
        .collection('transactions')
        .createIndex({ reference: 1 }, { name: 'reference_1', sparse: true });

      const u1 = new mongoose.Types.ObjectId();
      const u2 = new mongoose.Types.ObjectId();

      // Inject malformed whitespace + array + number + sparse empty string collision + object/empty-array reference
      await conn.db.collection('deposits').insertMany([
        { user: u1, depositReference: 'DEP-M1', amount: 100, utr: '' },
        { user: u2, depositReference: 'DEP-M2', amount: 100, utr: '' },
        { user: u1, depositReference: 'DEP-M3', amount: 100, utr: ' UTR_BAD ' },
        { user: u2, depositReference: 'DEP-M4', amount: 100, utr: ['ARR_UTR_01'] },
        { user: u1, depositReference: 'DEP-M5', amount: 100, utr: 987654321 },
      ]);
      await conn.db.collection('transactions').insertMany([
        { user: u1, type: 'credit', amount: 100, reference: { bad: 1 } },
        { user: u2, type: 'credit', amount: 100, reference: [] },
        { user: u1, type: 'debit', amount: 50, reference: ['TX_ARR_1'] },
      ]);

      const dryWithBadData = await planOrApplyIndexMigration({
        conn,
        apply: false,
        scope: 'historical_utr_reference',
        expectedDbName: 'minetrades_restore_verify_check',
      });
      assert.ok(dryWithBadData.blockers.some((b) => b.reason === 'SPARSE_NULL_OR_EMPTY_COLLISION'));
      assert.ok(dryWithBadData.blockers.some((b) => b.reason === 'MALFORMED_FIELD_VALUES'));
      const depDiag = dryWithBadData.valueDiagnostics.find((d) => d.collection === 'deposits');
      const txDiag = dryWithBadData.valueDiagnostics.find((d) => d.collection === 'transactions');
      assert.strictEqual(depDiag.nonStringCount, 2); // array + number
      assert.strictEqual(depDiag.malformedCount, 1); // padded string
      assert.strictEqual(txDiag.nonStringCount, 3); // object + empty array + string array

      await assert.rejects(
        () =>
          planOrApplyIndexMigration({
            conn,
            apply: true,
            confirmed: true,
            scope: 'historical_utr_reference',
            expectedDbName: 'minetrades_restore_verify_check',
          }),
        (err) => err.code === 'ERR_DUPLICATE_KEYS_BLOCK_MIGRATION'
      );

      // Existing legacy indexes must still be intact after blocker rejection
      const depIdxDuringBlock = await conn.db.collection('deposits').indexes();
      assert.ok(depIdxDuringBlock.some((i) => i.name === 'utr_1' && !i.unique));

      // Clean bad records (leaving multiple docs with omitted utr/reference to verify sparse behavior)
      await conn.db.collection('deposits').deleteMany({});
      await conn.db.collection('transactions').deleteMany({});
      await conn.db.collection('deposits').insertMany([
        { user: u1, depositReference: 'DEP-OK-1', amount: 100 },
        { user: u2, depositReference: 'DEP-OK-2', amount: 100 },
        { user: u1, depositReference: 'DEP-OK-3', amount: 100, utr: 'UTRVALID001' },
      ]);
      await conn.db.collection('transactions').insertMany([
        { user: u1, type: 'credit', amount: 100 },
        { user: u2, type: 'credit', amount: 100 },
        { user: u1, type: 'credit', amount: 100, reference: 'TXREFVALID001' },
      ]);

      // Dropping legacy indexes without separate confirmation MUST be rejected before any write
      await assert.rejects(
        () =>
          planOrApplyIndexMigration({
            conn,
            apply: true,
            confirmed: true,
            dropLegacyAfterVerify: true,
            scope: 'historical_utr_reference',
            expectedDbName: 'minetrades_restore_verify_check',
          }),
        (err) => err.code === 'ERR_LEGACY_CLEANUP_NOT_CONFIRMED'
      );

      // Default apply preserves legacy indexes automatically while creating & verifying replacement unique+sparse indexes
      const defaultApply = await planOrApplyIndexMigration({
        conn,
        apply: true,
        confirmed: true,
        scope: 'historical_utr_reference',
        expectedDbName: 'minetrades_restore_verify_check',
      });
      assert.strictEqual(defaultApply.legacyIndexesPreserved, true);
      assert.strictEqual(defaultApply.preDropVerification.verified, true);
      assert.strictEqual(defaultApply.verification.verified, true);
      assert.strictEqual(isIntegrityIndexesReady(), true);
      assert.ok(!defaultApply.executed.some((cmd) => cmd.includes('dropIndex')));

      const depIdxPhase1 = await conn.db.collection('deposits').indexes();
      const txIdxPhase1 = await conn.db.collection('transactions').indexes();
      assert.ok(depIdxPhase1.some((i) => i.name === 'utr_1' && !i.unique));
      assert.ok(depIdxPhase1.some((i) => i.name === 'utr_1_unique' && i.unique && i.sparse));
      assert.ok(txIdxPhase1.some((i) => i.name === 'reference_1' && !i.unique));
      assert.ok(txIdxPhase1.some((i) => i.name === 'reference_1_unique' && i.unique && i.sparse));

      // Duplicate non-empty UTR is already blocked even with legacy index preserved
      await assert.rejects(
        () =>
          conn.db.collection('deposits').insertOne({
            user: u2,
            depositReference: 'DEP-DUP-UTR',
            amount: 100,
            utr: 'UTRVALID001',
          }),
        (err) => err.code === 11000
      );

      // Existing valid unique indexes remain protected and are never removed on subsequent runs
      const postApplyCheck = await planOrApplyIndexMigration({
        conn,
        apply: true,
        confirmed: true,
        dropLegacyAfterVerify: true,
        confirmLegacyCleanup: true,
        scope: 'historical_utr_reference',
        expectedDbName: 'minetrades_restore_verify_check',
      });
      assert.strictEqual(postApplyCheck.verification.verified, true);
      assert.ok((await conn.db.collection('deposits').indexes()).some((i) => i.name === 'utr_1_unique' && i.unique));
    } finally {
      await conn.close();
      await mongod.stop();
    }
  });

  it('aborts migration with ERR_INDEX_DIAGNOSTICS_FAILED and zero mutations on countDocuments or aggregate errors, and preserves complete legacy options in rollbackPlan', async () => {
    const mongod = await MongoMemoryServer.create({
      instance: { dbName: 'minetrades_diag_abort_test' },
      ...BINARY_OPT,
    });
    const conn = await mongoose.createConnection(`${mongod.getUri()}minetrades_diag_abort_test`, {
      autoIndex: false,
      autoCreate: false,
    }).asPromise();

    try {
      await conn.db.collection('deposits').createIndex(
        { utr: 1 },
        {
          name: 'utr_1',
          sparse: true,
          collation: { locale: 'en', strength: 2 },
        }
      );

      // Rollback plan preserves complete legacy index options (including collation)
      const dryCollation = await planOrApplyIndexMigration({
        conn,
        apply: false,
        scope: 'historical_utr_reference',
        expectedDbName: 'minetrades_diag_abort_test',
      });
      const legacyRollback = dryCollation.rollbackPlan.find(
        (r) => r.type === 'recreateLegacyIndex' && r.collection === 'deposits'
      );
      assert.ok(legacyRollback);
      assert.deepStrictEqual(legacyRollback.options.collation.locale, 'en');
      assert.strictEqual(legacyRollback.options.collation.strength, 2);
      assert.strictEqual(legacyRollback.options.sparse, true);

      // Simulate countDocuments failure + track any attempted index mutations
      const realDb = conn.db;
      let createIndexCalls = 0;
      let dropIndexCalls = 0;

      const wrapCollectionWithFault = ({ failCount = false, failAggregate = false }) => {
        const realCol = realDb.collection('deposits');
        return {
          indexes: () => realCol.indexes(),
          countDocuments: (...args) =>
            failCount ? Promise.reject(new Error('Simulated countDocuments timeout')) : realCol.countDocuments(...args),
          aggregate: (...args) =>
            failAggregate
              ? { toArray: () => Promise.reject(new Error('Simulated aggregate pipeline failure')) }
              : realCol.aggregate(...args),
          createIndex: (...args) => {
            createIndexCalls += 1;
            return realCol.createIndex(...args);
          },
          dropIndex: (...args) => {
            dropIndexCalls += 1;
            return realCol.dropIndex(...args);
          },
        };
      };

      const faultCountConn = {
        db: {
          databaseName: 'minetrades_diag_abort_test',
          collection: (name) =>
            name === 'deposits' ? wrapCollectionWithFault({ failCount: true }) : realDb.collection(name),
        },
        host: '127.0.0.1',
      };

      await assert.rejects(
        () =>
          planOrApplyIndexMigration({
            conn: faultCountConn,
            apply: false,
            scope: 'historical_utr_reference',
            expectedDbName: 'minetrades_diag_abort_test',
          }),
        (err) => err.code === 'ERR_INDEX_DIAGNOSTICS_FAILED'
      );
      await assert.rejects(
        () =>
          planOrApplyIndexMigration({
            conn: faultCountConn,
            apply: true,
            confirmed: true,
            scope: 'historical_utr_reference',
            expectedDbName: 'minetrades_diag_abort_test',
          }),
        (err) => err.code === 'ERR_INDEX_DIAGNOSTICS_FAILED'
      );

      const faultAggConn = {
        db: {
          databaseName: 'minetrades_diag_abort_test',
          collection: (name) =>
            name === 'deposits' ? wrapCollectionWithFault({ failAggregate: true }) : realDb.collection(name),
        },
        host: '127.0.0.1',
      };

      await assert.rejects(
        () =>
          planOrApplyIndexMigration({
            conn: faultAggConn,
            apply: true,
            confirmed: true,
            scope: 'historical_utr_reference',
            expectedDbName: 'minetrades_diag_abort_test',
          }),
        (err) => err.code === 'ERR_INDEX_DIAGNOSTICS_FAILED'
      );

      // Zero createIndex or dropIndex mutations occurred after diagnostic failures
      assert.strictEqual(createIndexCalls, 0);
      assert.strictEqual(dropIndexCalls, 0);
      const indexesAfterFaults = await realDb.collection('deposits').indexes();
      assert.strictEqual(indexesAfterFaults.some((i) => i.name === 'utr_1'), true);
      assert.strictEqual(indexesAfterFaults.some((i) => i.name === 'utr_1_unique'), false);
    } finally {
      await conn.close();
      await mongod.stop();
    }
  });

  it('rejects live Razorpay keys in development at startup, SDK factory, and config level', () => {
    process.env.NODE_ENV = 'development';
    process.env.APP_ENV = 'development';
    process.env.RAZORPAY_KEY_ID = 'rzp_live_blockedInDevKey999';
    process.env.RAZORPAY_KEY_SECRET = 'rzp_live_secret_value_999';
    process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';

    assert.throws(
      () => validateProductionEnv(process.env),
      (err) => err.code === 'ERR_ENV_INVALID' && /ERR_LIVE_KEY_IN_DEVELOPMENT/.test(err.message)
    );

    setRazorpayInstance(null);
    assert.strictEqual(getRazorpayInstance(), null);

    const cfg = getPaymentConfig();
    assert.strictEqual(cfg.gatewayAvailable, false);
    assert.strictEqual(cfg.unavailableReason, 'GATEWAY_MODE_MISMATCH');
  });

  it('enforces DAILY_EARNINGS_SCHEDULER_ENABLED=false and FINANCIAL_OPERATIONS_ENABLED=false fail-closed', () => {
    process.env.NODE_ENV = 'production';
    process.env.APP_ENV = 'production';
    process.env.DAILY_EARNINGS_SCHEDULER_ENABLED = 'false';
    delete process.env.FINANCIAL_OPERATIONS_ENABLED;

    assert.strictEqual(isFinancialOperationsEnabled(process.env), false);
    assert.strictEqual(isSchedulerEnabled('DAILY_EARNINGS_SCHEDULER_ENABLED', process.env), false);

    startDailyEarningsScheduler({ forceInTest: true, intervalMs: 60000 });
    assert.strictEqual(isDailyEarningsSchedulerRunning(), false);

    const cfg = getPaymentConfig();
    assert.strictEqual(cfg.financialOperationsEnabled, false);
    assert.strictEqual(cfg.gatewayAvailable, false);
    assert.strictEqual(cfg.walletAvailable, false);
    assert.strictEqual(cfg.unavailableReason, 'FINANCIAL_OPERATIONS_DISABLED');
  });

  it('enforces hermetic test env sanitization and blocks dotenv/remote-URI leakage in unit and integration runners', async () => {
    assert.strictEqual(isDisposableLoopbackMongoUri('mongodb://127.0.0.1:27017/minetrades_test'), true);
    assert.strictEqual(isDisposableLoopbackMongoUri('mongodb://localhost:27017/minetrades_test'), true);
    assert.strictEqual(isDisposableLoopbackMongoUri('mongodb+srv://u:p@cluster0.mongodb.net/test'), false);
    assert.strictEqual(isDisposableLoopbackMongoUri('mongodb://evil.example.com/localhost'), false);

    const dirtyEnv = {
      NODE_ENV: 'production',
      APP_ENV: 'production',
      MONGODB_URI: 'mongodb+srv://prod:secret@cluster0.mongodb.net/test',
      MONGODB_TEST_URI: 'mongodb+srv://prod:secret@cluster0.mongodb.net/test',
      RAZORPAY_KEY_ID: 'rzp_live_leakedFromHostEnv',
      RAZORPAY_KEY_SECRET: 'live_secret_leaked',
      RAZORPAY_WEBHOOK_SECRET: 'webhook_secret_leaked_1234567890123456',
      FINANCIAL_OPERATIONS_ENABLED: 'true',
      DAILY_EARNINGS_SCHEDULER_ENABLED: 'true',
      ENCRYPTION_KEY: 'leaked_enc_key',
      JWT_SECRET: 'leaked_jwt_secret',
    };

    const cleaned = sanitizeTestProcessEnv({ ...dirtyEnv });
    assert.strictEqual(cleaned.NODE_ENV, 'test');
    assert.strictEqual(cleaned.DOTENV_CONFIG_PATH, TEST_DOTENV_DISABLED_PATH);
    assert.strictEqual(cleaned.APP_ENV, undefined);
    assert.strictEqual(cleaned.MONGODB_URI, undefined);
    assert.strictEqual(cleaned.MONGODB_TEST_URI, undefined);
    assert.strictEqual(cleaned.RAZORPAY_KEY_ID, undefined);
    assert.strictEqual(cleaned.RAZORPAY_KEY_SECRET, undefined);
    assert.strictEqual(cleaned.RAZORPAY_WEBHOOK_SECRET, undefined);
    assert.strictEqual(cleaned.FINANCIAL_OPERATIONS_ENABLED, undefined);
    assert.strictEqual(cleaned.DAILY_EARNINGS_SCHEDULER_ENABLED, undefined);
    assert.strictEqual(cleaned.ENCRYPTION_KEY, undefined);
    assert.strictEqual(cleaned.JWT_SECRET, undefined);

    const childEnv = buildSanitizedIntegrationChildEnv(dirtyEnv, {
      MONGODB_TEST_URI: 'mongodb://127.0.0.1:27999/minetrades_disposable_rs_test',
    });
    assert.strictEqual(childEnv.NODE_ENV, 'test');
    assert.strictEqual(childEnv.MONGODB_URI, undefined);
    assert.strictEqual(childEnv.RAZORPAY_KEY_ID, undefined);
    assert.strictEqual(childEnv.MONGODB_TEST_URI, 'mongodb://127.0.0.1:27999/minetrades_disposable_rs_test');

    // Verify DOTENV_CONFIG_PATH blocks loading server/.env
    const { config: loadDotenv } = await import('dotenv');
    const dotenvRes = loadDotenv({ path: process.env.DOTENV_CONFIG_PATH, quiet: true });
    assert.ok(dotenvRes.error);
    assert.strictEqual(Object.keys(dotenvRes.parsed || {}).length, 0);
  });

  it('prevents cached or mocked Razorpay clients from bypassing non-production LIVE restrictions and invalidates stale credentials', () => {
    // 1. Instantiate and cache a LIVE client in production
    process.env.NODE_ENV = 'production';
    process.env.APP_ENV = 'production';
    delete process.env.RAZORPAY_TEST_MODE_ALLOWED;
    process.env.RAZORPAY_KEY_ID = 'rzp_live_prodCacheTest1234';
    process.env.RAZORPAY_KEY_SECRET = 'live_secret_value_123456';

    const prodClient = getRazorpayInstance();
    assert.ok(prodClient, 'Expected live client to instantiate in production');

    // 2. Switching to development OR staging while rzp_live_ remains set MUST invalidate cache & return null
    process.env.NODE_ENV = 'development';
    process.env.APP_ENV = 'development';
    assert.strictEqual(getRazorpayInstance(), null);

    process.env.NODE_ENV = 'production';
    process.env.APP_ENV = 'staging';
    process.env.RAZORPAY_TEST_MODE_ALLOWED = 'true';
    assert.strictEqual(getRazorpayInstance(), null);

    // 3. Valid staging test client instantiates and re-instantiates cleanly when test credentials rotate
    process.env.RAZORPAY_KEY_ID = 'rzp_test_stagingKeyOne111';
    process.env.RAZORPAY_KEY_SECRET = 'staging_secret_one_111';
    const testClientOne = getRazorpayInstance();
    assert.ok(testClientOne);
    assert.strictEqual(getRazorpayInstance(), testClientOne);

    process.env.RAZORPAY_KEY_ID = 'rzp_test_stagingKeyTwo222';
    const testClientTwo = getRazorpayInstance();
    assert.ok(testClientTwo);
    assert.notStrictEqual(testClientTwo, testClientOne);

    // 4. Placeholder or disabled test-mode flag clears cached client cleanly
    process.env.RAZORPAY_TEST_MODE_ALLOWED = 'false';
    assert.strictEqual(getRazorpayInstance(), null);

    // 5. Even an injected mock client cannot bypass non-production LIVE credential restriction
    process.env.NODE_ENV = 'development';
    process.env.APP_ENV = 'development';
    process.env.RAZORPAY_KEY_ID = 'rzp_live_blockedWithMock999';
    setRazorpayInstance({ orders: { create: async () => ({ id: 'should_never_run' }) } });
    assert.strictEqual(getRazorpayInstance(), null);
  });

  it('halts already-running scheduled daily earnings batches cleanly when disabled or stopped mid-run', async () => {
    process.env.NODE_ENV = 'production';
    process.env.APP_ENV = 'production';
    process.env.DAILY_EARNINGS_SCHEDULER_ENABLED = 'true';

    // Start then inspect epoch before simulating mid-batch disable
    startDailyEarningsScheduler({ forceInTest: true, intervalMs: 600000 });
    assert.strictEqual(isDailyEarningsSchedulerRunning(), true);
    const { epoch } = getDailyEarningsSchedulerState();

    const origFind = UserPlan.find;
    const origUpdateMany = UserPlan.updateMany;
    const origUserPlanFindOneAndUpdate = UserPlan.findOneAndUpdate;
    const origWalletFindOne = Wallet.findOne;
    const origWalletFindOneAndUpdate = Wallet.findOneAndUpdate;
    const origDailyCreate = DailyEarning.create;
    const origDailyFindOne = DailyEarning.findOne;
    const origDailyCountDocuments = DailyEarning.countDocuments;
    const origDailyFindOneAndUpdate = DailyEarning.findOneAndUpdate;
    const origTxCreate = Transaction.create;
    const origAuditCreate = AuditLog.create;

    const u1 = new mongoose.Types.ObjectId();
    const u2 = new mongoose.Types.ObjectId();
    const subs = [
      {
        _id: new mongoose.Types.ObjectId(),
        user: u1,
        planName: 'Starter Plan',
        price: 300,
        eligiblePrincipal: 300,
        durationDays: 30,
        dailyRoiRate: 1300 / 30000,
        dailyEarningAmount: 13,
        dailyEarningPaise: 1300,
        dailyAmountPaise: 1300,
        status: 'active',
        isTest: false,
        environment: 'production',
        startDate: new Date(Date.now() - 86400000 * 2),
        endDate: new Date(Date.now() + 86400000 * 28),
        save: async function () {
          return this;
        },
      },
      {
        _id: new mongoose.Types.ObjectId(),
        user: u2,
        planName: 'Basic Plus',
        price: 500,
        eligiblePrincipal: 500,
        durationDays: 30,
        dailyRoiRate: 2250 / 50000,
        dailyEarningAmount: 22.5,
        dailyEarningPaise: 2250,
        dailyAmountPaise: 2250,
        status: 'active',
        isTest: false,
        environment: 'production',
        startDate: new Date(Date.now() - 86400000 * 2),
        endDate: new Date(Date.now() + 86400000 * 28),
        save: async function () {
          return this;
        },
      },
    ];

    let postedCount = 0;
    UserPlan.updateMany = async () => ({ modifiedCount: 0 });
    UserPlan.findOneAndUpdate = async (q) => subs.find((s) => String(s._id) === String(q._id)) || subs[0];
    UserPlan.find = () => subs;
    Wallet.findOne = async ({ user }) => ({
      _id: new mongoose.Types.ObjectId(),
      user,
      balance: 0,
      planIncome: 0,
      isTest: false,
      environment: 'production',
    });
    DailyEarning.countDocuments = async () => 0;
    DailyEarning.findOne = async () => null;
    DailyEarning.create = async (doc) => ({ ...doc, _id: new mongoose.Types.ObjectId(), save: async () => doc });
    DailyEarning.findOneAndUpdate = async (q, u) => ({
      _id: q._id,
      status: u?.$set?.status || 'POSTED',
      transaction: u?.$set?.transaction || null,
      transactionReference: u?.$set?.transactionReference || '',
    });
    Wallet.findOneAndUpdate = async (filter) => {
      // Stop scheduler immediately after first subscription mutates wallet cleanly
      if (String(filter.user) === String(u1)) {
        postedCount += 1;
        process.env.DAILY_EARNINGS_SCHEDULER_ENABLED = 'false';
        stopDailyEarningsScheduler();
      } else {
        postedCount += 1;
      }
      return { _id: new mongoose.Types.ObjectId(), user: filter.user, balance: 13, planIncome: 13 };
    };
    Transaction.create = async (doc) => ({ ...doc, _id: new mongoose.Types.ObjectId() });
    AuditLog.create = async (doc) => ({ ...doc, _id: new mongoose.Types.ObjectId() });

    try {
      const batchRes = await runDailyEarningsBatch({
        earningDate: '2026-12-10',
        _fromScheduler: true,
        _schedulerEpoch: epoch,
      });

      assert.strictEqual(batchRes.aborted, true);
      assert.strictEqual(batchRes.abortReason, 'SCHEDULER_DISABLED_OR_STOPPED');
      assert.strictEqual(batchRes.posted, 1);
      assert.strictEqual(postedCount, 1);

      // Direct scheduled subscription processing also refuses mutation once stopped
      await assert.rejects(
        () =>
          processDailyEarningForSubscription(subs[1], {
            earningDate: '2026-12-10',
            _fromScheduler: true,
            _schedulerEpoch: epoch,
          }),
        (err) => err.code === 'ERR_SCHEDULER_DISABLED'
      );
      assert.strictEqual(postedCount, 1);
    } finally {
      UserPlan.find = origFind;
      UserPlan.updateMany = origUpdateMany;
      UserPlan.findOneAndUpdate = origUserPlanFindOneAndUpdate;
      Wallet.findOne = origWalletFindOne;
      Wallet.findOneAndUpdate = origWalletFindOneAndUpdate;
      DailyEarning.create = origDailyCreate;
      DailyEarning.findOne = origDailyFindOne;
      DailyEarning.countDocuments = origDailyCountDocuments;
      DailyEarning.findOneAndUpdate = origDailyFindOneAndUpdate;
      Transaction.create = origTxCreate;
      AuditLog.create = origAuditCreate;
    }
  });
});

describe('Payment Security Fixes: Concurrency, Provenance & Historical Quarantine', () => {
  it('Fix 1: resolves concurrent same-deposit verifyDeposit races idempotently on Replica Set while preserving 409 for cross-deposit conflicts', async () => {
    const replSet = await MongoMemoryReplSet.create({
      replSet: { count: 1, name: 'rsFix1Test', dbName: 'minetrades_fix1_test' },
      instanceOpts: [{ launchTimeout: 60000, ...BINARY_OPT }],
    });
    const prevEnv = { ...process.env };
    try {
      process.env.NODE_ENV = 'test';
      process.env.APP_ENV = 'test';
      process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
      process.env.RAZORPAY_TEST_MODE_ALLOWED = 'true';
      process.env.RAZORPAY_KEY_ID = 'rzp_test_fix1_key_id';
      process.env.RAZORPAY_KEY_SECRET = 'rzp_test_fix1_secret_123456';

      await mongoose.connect(replSet.getUri());
      await Promise.all([
        Wallet.init(),
        Deposit.init(),
        Transaction.init(),
        GatewayPaymentClaim.init(),
      ]);
      resetIntegrityIndexStatus();

      const userId = new mongoose.Types.ObjectId();
      await Wallet.create({ user: userId, balance: 0, isTest: true, environment: 'test' });

      const dep1 = await Deposit.create({
        user: userId,
        wallet: (await Wallet.findOne({ user: userId }))._id,
        amount: 500,
        currency: 'INR',
        depositReference: 'DEP-FIX1-RACE-001',
        provider: 'razorpay',
        orderId: 'order_fix1_race_001',
        status: 'pending',
        idempotencyKey: 'key-fix1-race-001',
        isTest: true,
        gatewayMode: 'test',
        environment: 'test',
      });

      const payId = 'pay_fix1_race_001';
      setRazorpayInstance({
        orders: {
          fetch: async (id) => ({ id, status: 'paid', attempts: 1 }),
          fetchPayments: async (id) => ({
            items: [
              {
                id: payId,
                order_id: id,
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
          fetch: async (pid) => ({
            id: pid,
            order_id: 'order_fix1_race_001',
            status: 'captured',
            captured: true,
            amount: 50000,
            currency: 'INR',
            amount_refunded: 0,
            notes: { userId: String(userId) },
          }),
        },
      });

      const sig = crypto
        .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update(`${dep1.orderId}|${payId}`)
        .digest('hex');

      // Concurrent same-deposit verifyDeposit race: BOTH must succeed idempotently with 1 credit
      const [r1, r2] = await Promise.all([
        verifyDeposit(userId, {
          depositReference: dep1.depositReference,
          orderId: dep1.orderId,
          paymentId: payId,
          signature: sig,
        }),
        verifyDeposit(userId, {
          depositReference: dep1.depositReference,
          orderId: dep1.orderId,
          paymentId: payId,
          signature: sig,
        }),
      ]);

      assert.strictEqual(r1.success, true);
      assert.strictEqual(r2.success, true);
      assert.strictEqual([r1, r2].filter((r) => r.isAlreadyVerified === false).length, 1);
      assert.strictEqual([r1, r2].filter((r) => r.isAlreadyVerified === true).length, 1);
      assert.strictEqual((await Wallet.findOne({ user: userId })).balance, 500);
      assert.strictEqual(await Transaction.countDocuments({ reference: dep1.depositReference }), 1);
      assert.strictEqual(await GatewayPaymentClaim.countDocuments({ paymentId: payId }), 1);

      // Cross-deposit collision with same paymentId MUST still reject with 409 ERR_DUPLICATE_PAYMENT_ID
      const dep2 = await Deposit.create({
        user: userId,
        wallet: (await Wallet.findOne({ user: userId }))._id,
        amount: 500,
        currency: 'INR',
        depositReference: 'DEP-FIX1-COLLIDE-002',
        provider: 'razorpay',
        orderId: 'order_fix1_collide_002',
        status: 'pending',
        idempotencyKey: 'key-fix1-collide-002',
        isTest: true,
        gatewayMode: 'test',
        environment: 'test',
      });
      const sig2 = crypto
        .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update(`${dep2.orderId}|${payId}`)
        .digest('hex');

      await assert.rejects(
        () =>
          verifyDeposit(userId, {
            depositReference: dep2.depositReference,
            orderId: dep2.orderId,
            paymentId: payId,
            signature: sig2,
          }),
        (err) => err.statusCode === 409 && err.code === 'ERR_DUPLICATE_PAYMENT_ID'
      );

      // Mismatched second paymentId on already-completed deposit must also reject (409)
      await assert.rejects(
        () =>
          processDepositCredit({
            deposit: dep1,
            paymentId: 'pay_fix1_different',
            effectiveOrderId: dep1.orderId,
            gatewayPaymentEvidence: {
              verified: true,
              paymentId: 'pay_fix1_different',
              orderId: dep1.orderId,
              amount: 50000,
              currency: 'INR',
              status: 'captured',
            },
          }),
        (err) => err.statusCode === 409 || err.statusCode === 400
      );
      assert.strictEqual((await Wallet.findOne({ user: userId })).balance, 500);
    } finally {
      setRazorpayInstance(null);
      await mongoose.disconnect();
      await replSet.stop();
      process.env = prevEnv;
    }
  });

  it('Fix 2: marks Razorpay TEST deposits isTest=true consistently across development, test, and staging', async () => {
    const mongod = await MongoMemoryServer.create({
      instance: { dbName: 'minetrades_fix2_provenance' },
      ...BINARY_OPT,
    });
    const prevEnv = { ...process.env };
    try {
      await mongoose.connect(mongod.getUri());
      await Promise.all([Wallet.init(), Deposit.init()]);
      resetIntegrityIndexStatus();

      let orderSeq = 0;
      setRazorpayInstance({
        orders: {
          create: async ({ amount, currency, receipt }) => {
            orderSeq += 1;
            return { id: `order_test_fix2_${orderSeq}`, amount, currency, receipt, status: 'created' };
          },
          all: async () => ({ items: [] }),
        },
      });

      const environments = [
        { nodeEnv: 'development', appEnv: 'development', expectedProv: FINANCIAL_PROVENANCE.VERIFIED_SANDBOX },
        { nodeEnv: 'test', appEnv: 'test', expectedProv: FINANCIAL_PROVENANCE.VERIFIED_SANDBOX },
        { nodeEnv: 'production', appEnv: 'staging', expectedProv: FINANCIAL_PROVENANCE.STAGING },
      ];

      for (const cfg of environments) {
        process.env.NODE_ENV = cfg.nodeEnv;
        process.env.APP_ENV = cfg.appEnv;
        process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
        process.env.RAZORPAY_TEST_MODE_ALLOWED = 'true';
        process.env.RAZORPAY_KEY_ID = 'rzp_test_fix2_key';
        process.env.RAZORPAY_KEY_SECRET = 'rzp_test_fix2_secret_123456';

        const userId = new mongoose.Types.ObjectId();
        if (cfg.appEnv === 'staging') {
          await Wallet.create({ user: userId, balance: 0, isTest: true, environment: 'staging' });
        } else {
          await Wallet.create({ user: userId, balance: 0 });
        }

        const intent = await createDepositIntent(userId, {
          amount: 200,
          provider: 'razorpay',
          idempotencyKey: `fix2-key-${cfg.appEnv}`,
        });

        assert.strictEqual(intent.isTest, true, `Expected intent.isTest=true in ${cfg.appEnv}`);
        const depDoc = await Deposit.findOne({ depositReference: intent.depositReference });
        assert.strictEqual(depDoc.isTest, true);
        assert.strictEqual(depDoc.gatewayMode, 'test');
        assert.strictEqual(depDoc.environment, cfg.appEnv);
        assert.strictEqual(
          classifyFinancialRecordProvenance(depDoc.toObject(), { kind: 'deposit' }),
          cfg.expectedProv
        );
      }
    } finally {
      setRazorpayInstance(null);
      await mongoose.disconnect();
      await mongod.stop();
      process.env = prevEnv;
    }
  });

  it('Fix 3: records historical Wallet and UserPlan quarantine in AuditLog without unsupported metadata writes or balance changes', async () => {
    const mongod = await MongoMemoryServer.create({
      instance: { dbName: 'minetrades_fix3_quarantine' },
      ...BINARY_OPT,
    });
    try {
      await mongoose.connect(mongod.getUri());
      await Promise.all([Wallet.init(), UserPlan.init(), AuditLog.init()]);

      assert.strictEqual(Wallet.schema.path('metadata'), undefined);
      assert.strictEqual(UserPlan.schema.path('metadata'), undefined);

      const adminId = new mongoose.Types.ObjectId();
      const missingUserId = new mongoose.Types.ObjectId();
      const orphanWallet = await Wallet.create({
        user: missingUserId,
        balance: 9,
        planIncome: 9,
        processedOperations: ['DAILY_EARN:plan1:2026-12-01'],
      });
      const orphanPlan = await UserPlan.create({
        user: missingUserId,
        plan: new mongoose.Types.ObjectId(),
        planName: 'Starter Plan',
        price: 300,
        durationDays: 30,
        dailyRoiRate: 0.01,
        startDate: new Date('2026-11-07T00:00:00Z'),
        endDate: new Date('2026-12-07T00:00:00Z'),
        status: 'active',
        idempotencyKey: 'pay_dev_sim_ord_quarantine_test',
      });

      const wRes1 = await quarantineHistoricalRecordAudit({
        entityType: 'Wallet',
        entityId: orphanWallet._id,
        operationReference: `ORPHAN-WALLET-${orphanWallet._id}`,
        performedBy: adminId,
        reason: 'Orphaned historical wallet retaining INR 9 daily earnings balance for audit',
        stateBefore: { balance: orphanWallet.balance, planIncome: orphanWallet.planIncome },
        stateAfter: { balance: orphanWallet.balance, quarantined: true },
      });
      const wRes2 = await quarantineHistoricalRecordAudit({
        entityType: 'Wallet',
        entityId: orphanWallet._id,
        operationReference: `ORPHAN-WALLET-${orphanWallet._id}`,
        performedBy: adminId,
        reason: 'Orphaned historical wallet retaining INR 9 daily earnings balance for audit',
        stateBefore: { balance: orphanWallet.balance, planIncome: orphanWallet.planIncome },
        stateAfter: { balance: orphanWallet.balance, quarantined: true },
      });

      assert.strictEqual(wRes1.quarantined, true);
      assert.strictEqual(wRes1.isDuplicate, false);
      assert.strictEqual(wRes2.isDuplicate, true);

      const pRes1 = await quarantineHistoricalRecordAudit({
        entityType: 'UserPlan',
        entityId: orphanPlan._id,
        operationReference: orphanPlan.idempotencyKey,
        performedBy: adminId,
        reason: 'Orphaned historical dev_sim UserPlan quarantined for audit without deletion',
        stateBefore: { status: orphanPlan.status },
        stateAfter: { status: orphanPlan.status, quarantined: true },
      });
      assert.strictEqual(pRes1.quarantined, true);
      assert.strictEqual(pRes1.isDuplicate, false);

      // Historical records & INR 9 balance strictly preserved
      const reloadedWallet = await Wallet.findById(orphanWallet._id).lean();
      const reloadedPlan = await UserPlan.findById(orphanPlan._id).lean();
      assert.strictEqual(reloadedWallet.balance, 9);
      assert.strictEqual(reloadedWallet.metadata, undefined);
      assert.strictEqual(reloadedPlan.status, 'active');
      assert.strictEqual(reloadedPlan.metadata, undefined);
      assert.strictEqual(await AuditLog.countDocuments(), 2);
    } finally {
      await mongoose.disconnect();
      await mongod.stop();
    }
  });
});
