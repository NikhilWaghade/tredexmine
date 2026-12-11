import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDB, REQUIRED_INTEGRITY_INDEXES, verifyRequiredIntegrityIndexes } from '../src/config/db.js';

export const HISTORICAL_UTR_REFERENCE_SCOPE = Object.freeze([
  'deposits.utr',
  'transactions.reference',
]);

const buildStringDupPipeline = (field) => [
  {
    $match: {
      $expr: {
        $and: [{ $eq: [{ $type: `$${field}` }, 'string'] }, { $ne: [`$${field}`, ''] }],
      },
    },
  },
  { $group: { _id: `$${field}`, count: { $sum: 1 } } },
  { $match: { count: { $gt: 1 } } },
];

const buildNormalizedStringDupPipeline = (field) => [
  {
    $match: {
      $expr: {
        $and: [{ $eq: [{ $type: `$${field}` }, 'string'] }, { $ne: [`$${field}`, ''] }],
      },
    },
  },
  {
    $project: {
      normalized: { $trim: { input: `$${field}` } },
      raw: `$${field}`,
    },
  },
  { $match: { normalized: { $ne: '' } } },
  { $group: { _id: '$normalized', variants: { $addToSet: '$raw' }, count: { $sum: 1 } } },
  { $match: { count: { $gt: 1 } } },
];

const buildPartialStringDupPipeline = (field) => [
  {
    $match: {
      [field]: { $gt: '' },
      $expr: { $eq: [{ $type: `$${field}` }, 'string'] },
    },
  },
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

const runDiagnosticQuery = async (label, fn) => {
  try {
    return await fn();
  } catch (err) {
    const wrapped = new Error(
      `Financial integrity diagnostics failed (${label}): ${err?.message || 'Unknown error'}`,
      { cause: err }
    );
    wrapped.code = 'ERR_INDEX_DIAGNOSTICS_FAILED';
    throw wrapped;
  }
};

const buildNonStringFilter = (field) => ({
  [field]: { $exists: true },
  $expr: {
    $not: {
      $in: [{ $type: `$${field}` }, ['string', 'null', 'missing']],
    },
  },
});

const extractCompleteLegacyOptions = (indexSpec = {}) => {
  const cloned = { ...indexSpec };
  delete cloned.v;
  delete cloned.key;
  delete cloned.ns;
  return cloned;
};

const inspectCollectionFieldValues = async (nativeDb, target) => {
  const field = target.diagnosticField;
  if (!field) return null;

  const col = nativeDb.collection(target.collection);
  const usesCustomMalformed = Boolean(target.malformedMatch);
  const nullQuery = usesCustomMalformed
    ? { [field]: { $type: 'null' } }
    : { [field]: { $exists: true }, $expr: { $eq: [{ $type: `$${field}` }, 'null'] } };
  const emptyStringQuery = usesCustomMalformed
    ? { _id: { $exists: false } }
    : {
        [field]: { $exists: true },
        $expr: {
          $and: [{ $eq: [{ $type: `$${field}` }, 'string'] }, { $eq: [`$${field}`, ''] }],
        },
      };
  const missingQuery = { [field]: { $exists: false } };
  const malformedQuery = usesCustomMalformed
    ? target.malformedMatch
    : {
        [field]: { $exists: true },
        $expr: {
          $and: [
            { $eq: [{ $type: `$${field}` }, 'string'] },
            { $regexMatch: { input: `$${field}`, regex: '^\\s|\\s$' } },
          ],
        },
      };
  const nonStringQuery = usesCustomMalformed ? { _id: { $exists: false } } : buildNonStringFilter(field);

  const [
    nullCount,
    emptyStringCount,
    missingFieldCount,
    malformedCount,
    nonStringCount,
    normalizedDupGroups,
  ] = await Promise.all([
    runDiagnosticQuery(`${target.collection}.${field}.nullCount`, () =>
      col.countDocuments(nullQuery)
    ),
    runDiagnosticQuery(`${target.collection}.${field}.emptyStringCount`, () =>
      col.countDocuments(emptyStringQuery)
    ),
    runDiagnosticQuery(`${target.collection}.${field}.missingFieldCount`, () =>
      col.countDocuments(missingQuery)
    ),
    runDiagnosticQuery(`${target.collection}.${field}.malformedCount`, () =>
      col.countDocuments(malformedQuery)
    ),
    runDiagnosticQuery(`${target.collection}.${field}.nonStringCount`, () =>
      col.countDocuments(nonStringQuery)
    ),
    usesCustomMalformed
      ? Promise.resolve([])
      : runDiagnosticQuery(`${target.collection}.${field}.normalizedDuplicates`, () =>
          col.aggregate(buildNormalizedStringDupPipeline(field)).toArray()
        ),
  ]);

  return {
    collection: target.collection,
    field,
    nullCount,
    emptyStringCount,
    missingFieldCount,
    malformedCount,
    nonStringCount,
    normalizedDuplicateCount: normalizedDupGroups.length,
    normalizedDuplicateSamples: normalizedDupGroups.slice(0, 5).map((g) => ({
      normalizedValue: g._id,
      count: g.count,
      variants: g.variants,
    })),
  };
};

const getTargetKeyId = (target) => `${target.collection}.${target.diagnosticField || target.options.name}`;

const resolveScopedTargets = ({ scope = 'all', targets = null } = {}) => {
  if (Array.isArray(targets) && targets.length > 0) {
    const allowed = new Set(targets.map((t) => String(t).trim()));
    return TARGET_INDEX_DEFINITIONS.filter(
      (def) => allowed.has(getTargetKeyId(def)) || allowed.has(`${def.collection}.${def.options.name}`)
    );
  }
  if (scope === 'historical_utr_reference') {
    const allowed = new Set(HISTORICAL_UTR_REFERENCE_SCOPE);
    return TARGET_INDEX_DEFINITIONS.filter((def) => allowed.has(getTargetKeyId(def)));
  }
  if (scope !== 'all') {
    throw new Error(`Unsupported migration scope "${scope}". Allowed: "all", "historical_utr_reference".`);
  }
  return TARGET_INDEX_DEFINITIONS;
};

const resolveScopedSpecs = (scopedDefs) =>
  REQUIRED_INTEGRITY_INDEXES.filter((spec) =>
    scopedDefs.some(
      (def) => def.collection === spec.collection && sameKey(def.key, spec.key)
    )
  );

/**
 * Inspect existing indexes and duplicates and generate an Atlas M0 / MongoDB 8.0
 * strictly read-only dry-run migration plan (or apply changes only when `apply === true` and `confirmed === true`).
 */
export const planOrApplyIndexMigration = async ({
  conn = mongoose,
  apply = false,
  confirmed = false,
  scope = 'all',
  targets = null,
  expectedDbName = null,
  dropLegacyAfterVerify = false,
  confirmLegacyCleanup = false,
  allowProductionApply = false,
} = {}) => {
  const activeConn = conn?.connection || conn;
  const nativeDb = activeConn?.db;
  if (!nativeDb) {
    throw new Error('Active MongoDB connection db handle is required');
  }

  const databaseName = nativeDb.databaseName || '';
  const databaseTarget = {
    databaseName,
    expectedDbName: expectedDbName ? String(expectedDbName).trim() : null,
    matchesExpectedDb: expectedDbName ? databaseName === String(expectedDbName).trim() : true,
    isProductionDatabaseName: databaseName === 'test',
  };

  if (expectedDbName && !databaseTarget.matchesExpectedDb) {
    const err = new Error(
      `Database target mismatch: connected to "${databaseName}", expected "${expectedDbName}". Aborting without changes.`
    );
    err.code = 'ERR_DB_TARGET_MISMATCH';
    throw err;
  }

  if (apply && !confirmed) {
    throw new Error('Applying index changes requires explicit confirmation (confirmed=true)');
  }

  if (apply && dropLegacyAfterVerify === true && confirmLegacyCleanup !== true) {
    const err = new Error(
      'Dropping legacy indexes requires separate explicit confirmation (confirmLegacyCleanup=true).'
    );
    err.code = 'ERR_LEGACY_CLEANUP_NOT_CONFIRMED';
    throw err;
  }

  const clientHosts = activeConn?.client?.options?.hosts || activeConn?.client?.s?.options?.hosts || [];
  const connectedHost = String(activeConn?.host || clientHosts[0]?.host || '').toLowerCase();
  const isLocalLoopback =
    !activeConn?.client?.options?.srvHost &&
    (connectedHost === '127.0.0.1' || connectedHost === 'localhost' || connectedHost === '::1');

  if (
    apply &&
    databaseName === 'test' &&
    allowProductionApply !== true &&
    (!isLocalLoopback || Boolean(expectedDbName))
  ) {
    const err = new Error(
      'Refusing to apply index migration to production database "test" without explicit allowProductionApply=true confirmation.'
    );
    err.code = 'ERR_PRODUCTION_MIGRATION_BLOCKED';
    throw err;
  }

  const scopedDefinitions = resolveScopedTargets({ scope, targets });
  if (scopedDefinitions.length === 0) {
    throw new Error('No matching target index definitions found for requested migration scope.');
  }
  const scopedSpecs = resolveScopedSpecs(scopedDefinitions);

  const actions = [];
  const advisoryCleanupActions = [];
  const rollbackPlan = [];
  const blockers = [];
  const conflicts = [];
  const valueDiagnostics = [];
  const existingIndexesReport = {};
  const inspectedCollections = new Set();

  const fetchCollectionIndexesSafely = async (collectionName) =>
    runDiagnosticQuery(`${collectionName}.indexes`, async () => {
      try {
        return await nativeDb.collection(collectionName).indexes();
      } catch (err) {
        if (err?.code === 26 || err?.codeName === 'NamespaceNotFound') {
          return [];
        }
        throw err;
      }
    });

  for (const target of scopedDefinitions) {
    let rawIndexes = await fetchCollectionIndexesSafely(target.collection);
    if (existingIndexesReport[target.collection] === undefined) {
      existingIndexesReport[target.collection] = rawIndexes.map((idx) => ({
        ...extractCompleteLegacyOptions(idx),
        name: idx.name,
        key: idx.key,
        unique: Boolean(idx.unique),
        sparse: Boolean(idx.sparse),
        partialFilterExpression: idx.partialFilterExpression || null,
      }));
      inspectedCollections.add(target.collection);
    }

    const dupGroups = await runDiagnosticQuery(
      `${target.collection}.${target.options.name}.duplicates`,
      () => nativeDb.collection(target.collection).aggregate(target.duplicatePipeline).toArray()
    );
    const fieldDiag = await inspectCollectionFieldValues(nativeDb, target);
    if (fieldDiag) {
      valueDiagnostics.push({
        ...fieldDiag,
        duplicateGroupCount: dupGroups.length,
        duplicateSamples: dupGroups.slice(0, 5).map((d) => ({ value: d._id, count: d.count })),
        targetIndex: target.options.name,
      });
    }

    if (dupGroups.length > 0) {
      blockers.push({
        collection: target.collection,
        index: target.options.name,
        reason: 'DUPLICATE_NON_EMPTY_VALUES',
        duplicateGroupCount: dupGroups.length,
        sampleKey: dupGroups[0]._id,
      });
    }

    if (fieldDiag && fieldDiag.normalizedDuplicateCount > 0 && dupGroups.length === 0) {
      blockers.push({
        collection: target.collection,
        index: target.options.name,
        reason: 'WHITESPACE_NORMALIZED_DUPLICATE_VALUES',
        duplicateGroupCount: fieldDiag.normalizedDuplicateCount,
        sampleKey: fieldDiag.normalizedDuplicateSamples[0]?.normalizedValue || null,
      });
    }

    if (fieldDiag && (fieldDiag.malformedCount > 0 || fieldDiag.nonStringCount > 0)) {
      blockers.push({
        collection: target.collection,
        index: target.options.name,
        reason: 'MALFORMED_FIELD_VALUES',
        malformedCount: fieldDiag.malformedCount,
        nonStringCount: fieldDiag.nonStringCount,
      });
    }

    if (
      target.options.unique &&
      target.options.sparse &&
      !target.options.partialFilterExpression &&
      fieldDiag &&
      (fieldDiag.nullCount > 1 || fieldDiag.emptyStringCount > 1)
    ) {
      blockers.push({
        collection: target.collection,
        index: target.options.name,
        reason: 'SPARSE_NULL_OR_EMPTY_COLLISION',
        nullCount: fieldDiag.nullCount,
        emptyStringCount: fieldDiag.emptyStringCount,
      });
    }

    rawIndexes = await fetchCollectionIndexesSafely(target.collection);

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
      // Valid unique index already exists. Never remove an existing valid unique integrity index.
      for (const idx of sameKeyCandidates) {
        if (idx.name !== compliantCandidate.name && idx.unique !== true) {
          advisoryCleanupActions.push({
            type: 'dropRedundantIndex',
            collection: target.collection,
            indexName: idx.name,
            satisfiedBy: compliantCandidate.name,
            requiresManualConfirmation: true,
            command: `db.${target.collection}.dropIndex(${JSON.stringify(idx.name)});`,
          });
        }
      }
      continue;
    }

    // No compliant unique index exists yet. Preserve all existing indexes until replacement unique index is created AND verified.
    const toDrop = [...sameKeyCandidates];
    if (sameNameConflict && !toDrop.some((idx) => idx.name === sameNameConflict.name)) {
      toDrop.push(sameNameConflict);
    }

    const protectedUniqueIndexes = toDrop.filter((idx) => idx.unique === true);
    const nonUniqueLegacyIndexes = toDrop.filter((idx) => idx.unique !== true);

    if (protectedUniqueIndexes.length > 0) {
      for (const uniqueIdx of protectedUniqueIndexes) {
        conflicts.push({
          collection: target.collection,
          type: 'UNIQUE_OPTION_MISMATCH_PROTECTED',
          indexName: uniqueIdx.name,
          key: uniqueIdx.key,
          unique: true,
          protectedUniqueIndex: true,
          manualActionRequired: true,
          options: extractCompleteLegacyOptions(uniqueIdx),
        });
        blockers.push({
          collection: target.collection,
          index: target.options.name,
          existingIndexName: uniqueIdx.name,
          reason: 'PROTECTED_UNIQUE_INDEX_REQUIRES_MANUAL_REVIEW',
        });
      }
    }

    const replacementName = sameNameConflict
      ? `${target.options.name}_unique`
      : target.options.name;
    const replacementOptions = {
      ...target.options,
      name: replacementName,
    };

    // 1) Create replacement index first (preserving existing indexes during creation & verification)
    actions.push({
      type: 'createIndex',
      phase: 'create_replacement',
      collection: target.collection,
      key: target.key,
      options: replacementOptions,
      command: `db.${target.collection}.createIndex(${JSON.stringify(target.key)}, ${JSON.stringify(replacementOptions)});`,
    });
    rollbackPlan.push({
      type: 'dropReplacementIndex',
      collection: target.collection,
      indexName: replacementName,
      note: 'Only drop the replacement unique index if an equivalent legacy index has been restored and FINANCIAL_OPERATIONS_ENABLED=false is enforced.',
      command: `db.${target.collection}.dropIndex(${JSON.stringify(replacementName)});`,
    });

    // 2) Record non-unique legacy indexes as advisory / gated post-verify cleanup (preserved by default)
    for (const invalidIdx of nonUniqueLegacyIndexes) {
      const legacyOpts = extractCompleteLegacyOptions(invalidIdx);
      conflicts.push({
        collection: target.collection,
        type: 'NON_UNIQUE_CONFLICT',
        indexName: invalidIdx.name,
        key: invalidIdx.key,
        unique: false,
        sparse: Boolean(invalidIdx.sparse),
        partialFilterExpression: invalidIdx.partialFilterExpression || null,
        options: legacyOpts,
      });
      actions.push({
        type: 'dropIndex',
        phase: 'cleanup_legacy_after_verify',
        collection: target.collection,
        indexName: invalidIdx.name,
        satisfiedByReplacement: replacementName,
        requiresExplicitLegacyCleanupConfirmation: true,
        autoExecutedByDefault: false,
        command: `db.${target.collection}.dropIndex(${JSON.stringify(invalidIdx.name)});`,
      });
      advisoryCleanupActions.push({
        type: 'dropRedundantIndex',
        collection: target.collection,
        indexName: invalidIdx.name,
        satisfiedBy: replacementName,
        requiresManualConfirmation: true,
        command: `db.${target.collection}.dropIndex(${JSON.stringify(invalidIdx.name)});`,
      });
      rollbackPlan.push({
        type: 'recreateLegacyIndex',
        collection: target.collection,
        key: invalidIdx.key,
        options: legacyOpts,
        rawIndexSpec: invalidIdx,
        command: `db.${target.collection}.createIndex(${JSON.stringify(invalidIdx.key)}, ${JSON.stringify(legacyOpts)});`,
      });
    }
  }

  if (apply && blockers.length > 0) {
    const err = new Error(
      `Cannot apply unique index migration while duplicates, malformed values, or protected unique index conflicts exist: ${JSON.stringify(blockers)}`
    );
    err.code = 'ERR_DUPLICATE_KEYS_BLOCK_MIGRATION';
    throw err;
  }

  const executed = [];
  let preDropVerification = null;
  const shouldDropLegacy = apply && dropLegacyAfterVerify === true && confirmLegacyCleanup === true;

  if (apply) {
    const createActions = actions.filter((a) => a.type === 'createIndex');
    const dropActions = actions.filter((a) => a.type === 'dropIndex');

    // Phase 1: Create replacement unique indexes while preserving legacy indexes untouched
    for (const action of createActions) {
      await nativeDb.collection(action.collection).createIndex(action.key, action.options);
      executed.push(action.command);
    }

    // Phase 2: Verify replacement indexes are active and compliant BEFORE any optional legacy cleanup
    preDropVerification = await verifyRequiredIntegrityIndexes({
      conn: activeConn,
      specs: scopedSpecs,
    });
    if (!preDropVerification.verified) {
      const err = new Error(
        `Replacement unique indexes failed verification; existing indexes were preserved: ${JSON.stringify(
          preDropVerification.missingOrInvalid
        )}`
      );
      err.code = 'ERR_REPLACEMENT_INDEX_VERIFICATION_FAILED';
      throw err;
    }

    // Phase 3: Legacy indexes stay preserved by default; cleanup runs only with explicit confirmation
    if (shouldDropLegacy) {
      for (const action of dropActions) {
        if (action.protectedUniqueIndex) continue;
        await nativeDb.collection(action.collection).dropIndex(action.indexName);
        executed.push(action.command);
      }
    }
  }

  const verification = await verifyRequiredIntegrityIndexes({
    conn: activeConn,
    specs: scopedSpecs,
  });

  return {
    mode: apply ? 'apply' : 'dry-run',
    readOnly: !apply,
    scope: Array.isArray(targets) && targets.length > 0 ? 'custom' : scope,
    databaseTarget,
    legacyIndexesPreserved: !shouldDropLegacy,
    legacyCleanupConfirmed: Boolean(confirmLegacyCleanup),
    collectionsInspected: Array.from(inspectedCollections),
    targetIndexes: scopedDefinitions.map((d) => ({
      collection: d.collection,
      key: d.key,
      options: d.options,
    })),
    blockers,
    conflicts,
    valueDiagnostics,
    existingIndexesReport,
    actions,
    advisoryCleanupActions,
    rollbackPlan,
    preDropVerification,
    executed,
    verification,
  };
};

const runCli = async () => {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const confirmed = args.includes('--confirm-index-migration=YES');
  const allowProductionApply = args.includes('--allow-production-apply=YES');
  const dropLegacyAfterVerify =
    args.includes('--drop-legacy-indexes') || args.includes('--cleanup-legacy');
  const confirmLegacyCleanup = args.includes('--confirm-legacy-cleanup=YES');
  const scopeArg = args.find((a) => a.startsWith('--scope='));
  const scope = scopeArg ? scopeArg.slice('--scope='.length).trim() : 'all';
  const targetDbArg = args.find((a) => a.startsWith('--target-db='));
  const expectedDbName = targetDbArg ? targetDbArg.slice('--target-db='.length).trim() : null;

  if (apply && !expectedDbName) {
    throw new Error('Applying index migration via CLI requires explicit --target-db=<databaseName>.');
  }

  // Strictly disable Mongoose implicit autoIndex/autoCreate so dry-run inspection is truly read-only.
  await connectDB({ autoIndex: false, autoCreate: false });
  try {
    const result = await planOrApplyIndexMigration({
      apply,
      confirmed,
      scope,
      expectedDbName,
      dropLegacyAfterVerify,
      confirmLegacyCleanup,
      allowProductionApply,
    });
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
  HISTORICAL_UTR_REFERENCE_SCOPE,
  TARGET_INDEX_DEFINITIONS,
  planOrApplyIndexMigration,
};
