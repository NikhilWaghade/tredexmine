import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDB, REQUIRED_INTEGRITY_INDEXES, verifyRequiredIntegrityIndexes } from '../src/config/db.js';

const buildStringDupPipeline = (field) => [
  { $match: { [field]: { $type: 'string', $ne: '' } } },
  { $group: { _id: `$${field}`, count: { $sum: 1 } } },
  { $match: { count: { $gt: 1 } } },
];

const buildPartialStringDupPipeline = (field) => [
  { $match: { [field]: { $gt: '' } } },
  { $group: { _id: `$${field}`, count: { $sum: 1 } } },
  { $match: { count: { $gt: 1 } } },
];

export const TARGET_INDEX_DEFINITIONS = [
  {
    collection: 'deposits',
    key: { depositReference: 1 },
    options: { name: 'depositReference_1', unique: true },
    diagnosticField: 'depositReference',
    duplicatePipeline: buildStringDupPipeline('depositReference'),
  },
  {
    collection: 'deposits',
    key: { utr: 1 },
    options: { name: 'utr_1', unique: true, sparse: true },
    diagnosticField: 'utr',
    duplicatePipeline: buildStringDupPipeline('utr'),
  },
  {
    collection: 'deposits',
    key: { paymentId: 1 },
    options: {
      name: 'unique_deposit_paymentId',
      unique: true,
      partialFilterExpression: { paymentId: { $gt: '' } },
    },
    diagnosticField: 'paymentId',
    duplicatePipeline: buildPartialStringDupPipeline('paymentId'),
  },
  {
    collection: 'deposits',
    key: { user: 1, idempotencyKey: 1 },
    options: {
      name: 'unique_deposit_user_idempotencyKey',
      unique: true,
      partialFilterExpression: { idempotencyKey: { $gt: '' } },
    },
    diagnosticField: 'idempotencyKey',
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
    diagnosticField: 'orderId',
    duplicatePipeline: buildStringDupPipeline('orderId'),
  },
  {
    collection: 'payments',
    key: { paymentId: 1 },
    options: {
      name: 'unique_payment_paymentId',
      unique: true,
      partialFilterExpression: { paymentId: { $gt: '' } },
    },
    diagnosticField: 'paymentId',
    duplicatePipeline: buildPartialStringDupPipeline('paymentId'),
  },
  {
    collection: 'payments',
    key: { user: 1, idempotencyKey: 1 },
    options: {
      name: 'unique_payment_user_idempotencyKey',
      unique: true,
      partialFilterExpression: { idempotencyKey: { $gt: '' } },
    },
    diagnosticField: 'idempotencyKey',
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
    diagnosticField: 'reference',
    duplicatePipeline: buildStringDupPipeline('reference'),
  },
  {
    collection: 'webhookevents',
    key: { provider: 1, eventId: 1 },
    options: { name: 'provider_1_eventId_1', unique: true },
    diagnosticField: 'eventId',
    duplicatePipeline: [
      { $match: { eventId: { $type: 'string', $ne: '' } } },
      { $group: { _id: { provider: '$provider', eventId: '$eventId' }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
  {
    collection: 'wallets',
    key: { user: 1 },
    options: { name: 'user_1', unique: true },
    diagnosticField: 'user',
    malformedMatch: { $or: [{ user: null }, { user: { $exists: false } }] },
    duplicatePipeline: [
      { $match: { user: { $ne: null } } },
      { $group: { _id: '$user', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
  {
    collection: 'withdrawals',
    key: { withdrawalReference: 1 },
    options: { name: 'withdrawalReference_1', unique: true },
    diagnosticField: 'withdrawalReference',
    duplicatePipeline: buildStringDupPipeline('withdrawalReference'),
  },
  {
    collection: 'withdrawals',
    key: { user: 1, idempotencyKey: 1 },
    options: { name: 'user_1_idempotencyKey_1', unique: true, sparse: true },
    diagnosticField: 'idempotencyKey',
    duplicatePipeline: [
      { $match: { idempotencyKey: { $type: 'string', $ne: '' } } },
      { $group: { _id: { user: '$user', idempotencyKey: '$idempotencyKey' }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
  {
    collection: 'userplans',
    key: { user: 1, idempotencyKey: 1 },
    options: { name: 'user_1_idempotencyKey_1', unique: true, sparse: true },
    diagnosticField: 'idempotencyKey',
    duplicatePipeline: [
      { $match: { idempotencyKey: { $type: 'string', $ne: '' } } },
      { $group: { _id: { user: '$user', idempotencyKey: '$idempotencyKey' }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
  {
    collection: 'dailyearnings',
    key: { userPlan: 1, earningDate: 1 },
    options: { name: 'userPlan_1_earningDate_1', unique: true },
    diagnosticField: 'earningDate',
    duplicatePipeline: [
      { $match: { earningDate: { $type: 'string', $ne: '' } } },
      { $group: { _id: { userPlan: '$userPlan', earningDate: '$earningDate' }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
  {
    collection: 'referralrewards',
    key: { referredUser: 1 },
    options: { name: 'referredUser_1', unique: true },
    diagnosticField: 'referredUser',
    malformedMatch: { $or: [{ referredUser: null }, { referredUser: { $exists: false } }] },
    duplicatePipeline: [
      { $match: { referredUser: { $ne: null } } },
      { $group: { _id: '$referredUser', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ],
  },
  {
    collection: 'referralrewards',
    key: { reference: 1 },
    options: { name: 'reference_1', unique: true },
    diagnosticField: 'reference',
    duplicatePipeline: buildStringDupPipeline('reference'),
  },
  {
    collection: 'gatewaypaymentclaims',
    key: { paymentId: 1 },
    options: { name: 'paymentId_1', unique: true },
    diagnosticField: 'paymentId',
    duplicatePipeline: buildStringDupPipeline('paymentId'),
  },
];

const sameKey = (a, b) =>
  JSON.stringify(Object.entries(a || {})) === JSON.stringify(Object.entries(b || {}));

const canonicalizeFilter = (value) => {
  if (Array.isArray(value)) return value.map(canonicalizeFilter);
  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((acc, k) => {
        acc[k] = canonicalizeFilter(value[k]);
        return acc;
      }, {});
  }
  return value;
};

const partialFiltersMatch = (a, b) =>
  JSON.stringify(canonicalizeFilter(a || null)) === JSON.stringify(canonicalizeFilter(b || null));

const isCandidateCompliant = (idx, target) => {
  if (!idx) return false;
  if (target.options.unique && idx.unique !== true) return false;
  if (target.options.partialFilterExpression) {
    if (!idx.partialFilterExpression) return false;
    if (!partialFiltersMatch(idx.partialFilterExpression, target.options.partialFilterExpression)) {
      return false;
    }
  } else if (target.options.sparse && !idx.sparse && !idx.partialFilterExpression) {
    return false;
  }
  return true;
};

const inspectCollectionFieldValues = async (nativeDb, target) => {
  const field = target.diagnosticField;
  if (!field) return null;

  const col = nativeDb.collection(target.collection);
  const malformedQuery = target.malformedMatch || {
    [field]: { $type: 'string', $regex: /^\s|\s$/ },
  };

  const [nullCount, emptyStringCount, malformedCount] = await Promise.all([
    col.countDocuments({ [field]: null }).catch(() => 0),
    col.countDocuments({ [field]: '' }).catch(() => 0),
    col.countDocuments(malformedQuery).catch(() => 0),
  ]);

  return {
    collection: target.collection,
    field,
    nullCount,
    emptyStringCount,
    malformedCount,
  };
};

/**
 * Inspect existing indexes and duplicates and generate an Atlas M0 / MongoDB 8.0
 * strictly read-only dry-run migration plan (or apply changes only when `apply === true` and `confirmed === true`).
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
  const advisoryCleanupActions = [];
  const blockers = [];
  const conflicts = [];
  const valueDiagnostics = [];
  const existingIndexesReport = {};
  const inspectedCollections = new Set();

  for (const target of TARGET_INDEX_DEFINITIONS) {
    let existingIndexes = existingIndexesReport[target.collection];
    if (existingIndexes === undefined) {
      existingIndexes = [];
      try {
        existingIndexes = await nativeDb.collection(target.collection).indexes();
      } catch (err) {
        if (err?.code !== 26 && err?.codeName !== 'NamespaceNotFound') {
          throw err;
        }
      }
      existingIndexesReport[target.collection] = existingIndexes.map((idx) => ({
        name: idx.name,
        key: idx.key,
        unique: Boolean(idx.unique),
        sparse: Boolean(idx.sparse),
        partialFilterExpression: idx.partialFilterExpression || null,
      }));
      inspectedCollections.add(target.collection);
    }

    const dupGroups = await nativeDb
      .collection(target.collection)
      .aggregate(target.duplicatePipeline)
      .toArray();
    const fieldDiag = await inspectCollectionFieldValues(nativeDb, target);
    if (fieldDiag) {
      valueDiagnostics.push({
        ...fieldDiag,
        duplicateGroupCount: dupGroups.length,
        targetIndex: target.options.name,
      });
    }

    if (dupGroups.length > 0) {
      blockers.push({
        collection: target.collection,
        index: target.options.name,
        duplicateGroupCount: dupGroups.length,
        sampleKey: dupGroups[0]._id,
      });
    }

    const rawIndexes = await nativeDb
      .collection(target.collection)
      .indexes()
      .catch((err) => {
        if (err?.code === 26 || err?.codeName === 'NamespaceNotFound') return [];
        throw err;
      });

    const sameKeyCandidates = rawIndexes.filter((idx) => sameKey(idx.key, target.key));
    const compliantCandidate = sameKeyCandidates.find((idx) => isCandidateCompliant(idx, target));
    const sameNameConflict = rawIndexes.find(
      (idx) => idx.name === target.options.name && !isCandidateCompliant(idx, target)
    );

    if (sameNameConflict && compliantCandidate && sameNameConflict.name !== compliantCandidate.name) {
      conflicts.push({
        collection: target.collection,
        type: 'INDEX_NAME_COLLISION',
        existingIndexName: sameNameConflict.name,
      });
    }

    if (compliantCandidate) {
      // Valid unique index already exists. Report any coexisting non-unique indexes cleanly without blocking or false failing.
      for (const idx of sameKeyCandidates) {
        if (idx.name !== compliantCandidate.name && idx.unique !== true) {
          advisoryCleanupActions.push({
            type: 'dropRedundantIndex',
            collection: target.collection,
            indexName: idx.name,
            satisfiedBy: compliantCandidate.name,
            command: `db.${target.collection}.dropIndex(${JSON.stringify(idx.name)});`,
          });
        }
      }
      continue;
    }

    // No compliant unique index exists yet — detect invalid indexes to drop before creating the compliant index.
    const toDrop = [...sameKeyCandidates];
    if (sameNameConflict && !toDrop.some((idx) => idx.name === sameNameConflict.name)) {
      toDrop.push(sameNameConflict);
    }

    for (const invalidIdx of toDrop) {
      conflicts.push({
        collection: target.collection,
        type: invalidIdx.unique !== true ? 'NON_UNIQUE_CONFLICT' : 'OPTION_MISMATCH_CONFLICT',
        indexName: invalidIdx.name,
        key: invalidIdx.key,
        unique: Boolean(invalidIdx.unique),
        sparse: Boolean(invalidIdx.sparse),
        partialFilterExpression: invalidIdx.partialFilterExpression || null,
      });
      actions.push({
        type: 'dropIndex',
        collection: target.collection,
        indexName: invalidIdx.name,
        command: `db.${target.collection}.dropIndex(${JSON.stringify(invalidIdx.name)});`,
      });
    }

    actions.push({
      type: 'createIndex',
      collection: target.collection,
      key: target.key,
      options: target.options,
      command: `db.${target.collection}.createIndex(${JSON.stringify(target.key)}, ${JSON.stringify(target.options)});`,
    });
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
    readOnly: !apply,
    collectionsInspected: Array.from(inspectedCollections),
    blockers,
    conflicts,
    valueDiagnostics,
    existingIndexesReport,
    actions,
    advisoryCleanupActions,
    executed,
    verification,
  };
};

const runCli = async () => {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const confirmed = args.includes('--confirm-index-migration=YES');

  // Strictly disable Mongoose implicit autoIndex/autoCreate so dry-run inspection is truly read-only.
  await connectDB({ autoIndex: false, autoCreate: false });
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
