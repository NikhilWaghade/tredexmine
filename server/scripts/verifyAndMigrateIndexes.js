import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDB, REQUIRED_INTEGRITY_INDEXES, verifyRequiredIntegrityIndexes } from '../src/config/db.js';

const TARGET_INDEX_DEFINITIONS = [
  {
    collection: 'deposits',
    key: { depositReference: 1 },
    options: { name: 'depositReference_1', unique: true },
    duplicatePipeline: [
      { $match: { depositReference: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$depositReference', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
  {
    collection: 'deposits',
    key: { utr: 1 },
    options: { name: 'utr_1', unique: true, sparse: true },
    duplicatePipeline: [
      { $match: { utr: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$utr', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
  {
    collection: 'deposits',
    key: { paymentId: 1 },
    options: {
      name: 'unique_deposit_paymentId',
      unique: true,
      partialFilterExpression: { paymentId: { $gt: '' } },
    },
    duplicatePipeline: [
      { $match: { paymentId: { $gt: '' } } },
      { $group: { _id: '$paymentId', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
  {
    collection: 'deposits',
    key: { user: 1, idempotencyKey: 1 },
    options: {
      name: 'unique_deposit_user_idempotencyKey',
      unique: true,
      partialFilterExpression: { idempotencyKey: { $gt: '' } },
    },
    duplicatePipeline: [
      { $match: { idempotencyKey: { $gt: '' } } },
      { $group: { _id: { user: '$user', idempotencyKey: '$idempotencyKey' }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
  {
    collection: 'payments',
    key: { orderId: 1 },
    options: { name: 'orderId_1', unique: true },
    duplicatePipeline: [
      { $match: { orderId: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$orderId', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
  {
    collection: 'payments',
    key: { paymentId: 1 },
    options: {
      name: 'unique_payment_paymentId',
      unique: true,
      partialFilterExpression: { paymentId: { $gt: '' } },
    },
    duplicatePipeline: [
      { $match: { paymentId: { $gt: '' } } },
      { $group: { _id: '$paymentId', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
  {
    collection: 'payments',
    key: { user: 1, idempotencyKey: 1 },
    options: {
      name: 'unique_payment_user_idempotencyKey',
      unique: true,
      partialFilterExpression: { idempotencyKey: { $gt: '' } },
    },
    duplicatePipeline: [
      { $match: { idempotencyKey: { $gt: '' } } },
      { $group: { _id: { user: '$user', idempotencyKey: '$idempotencyKey' }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
  {
    collection: 'transactions',
    key: { reference: 1 },
    options: { name: 'reference_1', unique: true, sparse: true },
    duplicatePipeline: [
      { $match: { reference: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$reference', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
];

const sameKey = (a, b) => JSON.stringify(Object.entries(a || {})) === JSON.stringify(Object.entries(b || {}));

/**
 * Inspect existing indexes and duplicates and generate an Atlas M0 / MongoDB 8.0
 * dry-run migration plan (or apply changes only when `apply === true` and `confirmed === true`).
 */
export const planOrApplyIndexMigration = async ({
  conn = mongoose,
  apply = false,
  confirmed = false,
} = {}) => {
  const activeConn = conn?.connection || conn;
  const nativeDb = activeConn?.db;
  if (!nativeDb) {
    throw new Error('Active MongoDB connection db handle is required');
  }

  if (apply && !confirmed) {
    throw new Error('Applying index changes requires explicit confirmation (confirmed=true)');
  }

  const actions = [];
  const blockers = [];

  for (const target of TARGET_INDEX_DEFINITIONS) {
    let existingIndexes = [];
    try {
      existingIndexes = await nativeDb.collection(target.collection).indexes();
    } catch (err) {
      if (err?.code !== 26 && err?.codeName !== 'NamespaceNotFound') {
        throw err;
      }
    }

    const dupGroups = await nativeDb
      .collection(target.collection)
      .aggregate(target.duplicatePipeline)
      .toArray();
    if (dupGroups.length > 0) {
      blockers.push({
        collection: target.collection,
        index: target.options.name,
        duplicateGroupCount: dupGroups.length,
        sampleKey: dupGroups[0]._id,
      });
    }

    const matchingKey = existingIndexes.find((idx) => sameKey(idx.key, target.key));
    const needsDrop =
      Boolean(matchingKey) &&
      (matchingKey.unique !== true ||
        (target.options.sparse && !matchingKey.sparse) ||
        (target.options.partialFilterExpression &&
          JSON.stringify(matchingKey.partialFilterExpression || null) !==
            JSON.stringify(target.options.partialFilterExpression)));

    const needsCreate = !matchingKey || needsDrop;

    if (needsDrop) {
      actions.push({
        type: 'dropIndex',
        collection: target.collection,
        indexName: matchingKey.name,
        command: `db.${target.collection}.dropIndex(${JSON.stringify(matchingKey.name)});`,
      });
    }
    if (needsCreate) {
      actions.push({
        type: 'createIndex',
        collection: target.collection,
        key: target.key,
        options: target.options,
        command: `db.${target.collection}.createIndex(${JSON.stringify(target.key)}, ${JSON.stringify(target.options)});`,
      });
    }
  }

  if (apply && blockers.length > 0) {
    const err = new Error(
      `Cannot apply unique index migration while duplicates exist: ${JSON.stringify(blockers)}`
    );
    err.code = 'ERR_DUPLICATE_KEYS_BLOCK_MIGRATION';
    throw err;
  }

  const executed = [];
  if (apply) {
    for (const action of actions) {
      if (action.type === 'dropIndex') {
        await nativeDb.collection(action.collection).dropIndex(action.indexName);
        executed.push(action.command);
      } else if (action.type === 'createIndex') {
        await nativeDb.collection(action.collection).createIndex(action.key, action.options);
        executed.push(action.command);
      }
    }
  }

  const verification = await verifyRequiredIntegrityIndexes({
    conn: activeConn,
    specs: REQUIRED_INTEGRITY_INDEXES,
  });

  return {
    mode: apply ? 'apply' : 'dry-run',
    blockers,
    actions,
    executed,
    verification,
  };
};

const runCli = async () => {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const confirmed = args.includes('--confirm-index-migration=YES');

  await connectDB();
  try {
    const result = await planOrApplyIndexMigration({ apply, confirmed });
    console.log(JSON.stringify(result, null, 2));
    if (result.blockers.length > 0 || (apply && !result.verification.verified)) {
      process.exitCode = 1;
    }
  } finally {
    await mongoose.disconnect();
  }
};

const isDirectRun =
  process.argv[1] &&
  (fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) ||
    process.argv[1].endsWith('verifyAndMigrateIndexes.js'));

if (isDirectRun) {
  runCli().catch((err) => {
    console.error('[IndexMigration] Error:', err.message);
    process.exit(1);
  });
}

export default {
  TARGET_INDEX_DEFINITIONS,
  planOrApplyIndexMigration,
};
