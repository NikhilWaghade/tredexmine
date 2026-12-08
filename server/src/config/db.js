
import mongoose from 'mongoose';

/**
 * Tracks only an in-flight connection attempt.
 * Resolved and rejected promises are not retained.
 */
let connectionPromise = null;

/**
 * Canonical integrity indexes required before live financial mutations can proceed.
 */
export const REQUIRED_INTEGRITY_INDEXES = Object.freeze([
  { collection: 'deposits', key: { depositReference: 1 }, unique: true, label: 'deposits.depositReference (unique)' },
  { collection: 'deposits', key: { utr: 1 }, unique: true, requireSparseOrPartial: true, label: 'deposits.utr (unique, sparse/partial)' },
  { collection: 'deposits', key: { paymentId: 1 }, unique: true, requirePartial: true, label: 'deposits.paymentId (unique, partialFilterExpression)' },
  { collection: 'deposits', key: { user: 1, idempotencyKey: 1 }, unique: true, requirePartial: true, label: 'deposits.{user,idempotencyKey} (unique, partialFilterExpression)' },
  { collection: 'payments', key: { orderId: 1 }, unique: true, label: 'payments.orderId (unique)' },
  { collection: 'payments', key: { paymentId: 1 }, unique: true, requireSparseOrPartial: true, label: 'payments.paymentId (unique, partial/sparse)' },
  { collection: 'transactions', key: { reference: 1 }, unique: true, requireSparseOrPartial: true, label: 'transactions.reference (unique, sparse/partial)' },
  { collection: 'webhookevents', key: { provider: 1, eventId: 1 }, unique: true, label: 'webhookevents.{provider,eventId} (unique)' },
  { collection: 'wallets', key: { user: 1 }, unique: true, label: 'wallets.user (unique)' },
  { collection: 'withdrawals', key: { withdrawalReference: 1 }, unique: true, label: 'withdrawals.withdrawalReference (unique)' },
  { collection: 'withdrawals', key: { user: 1, idempotencyKey: 1 }, unique: true, requireSparseOrPartial: true, label: 'withdrawals.{user,idempotencyKey} (unique, sparse/partial)' },
  { collection: 'userplans', key: { user: 1, idempotencyKey: 1 }, unique: true, requireSparseOrPartial: true, label: 'userplans.{user,idempotencyKey} (unique, sparse/partial)' },
  { collection: 'dailyearnings', key: { userPlan: 1, earningDate: 1 }, unique: true, label: 'dailyearnings.{userPlan,earningDate} (unique)' },
  { collection: 'referralrewards', key: { referredUser: 1 }, unique: true, label: 'referralrewards.referredUser (unique)' },
  { collection: 'referralrewards', key: { reference: 1 }, unique: true, label: 'referralrewards.reference (unique)' },
]);

let integrityIndexState = {
  checked: false,
  verified: true,
  missingOrInvalid: [],
  checkedAt: null,
  lastError: null,
};

const keysMatch = (actualKey, expectedKey) => {
  if (!actualKey || !expectedKey) return false;
  const actualEntries = Object.entries(actualKey);
  const expectedEntries = Object.entries(expectedKey);
  if (actualEntries.length !== expectedEntries.length) return false;
  return expectedEntries.every(([k, v], i) => actualEntries[i][0] === k && actualEntries[i][1] === v);
};

export const getIntegrityIndexStatus = () => ({
  ...integrityIndexState,
  missingOrInvalid: [...integrityIndexState.missingOrInvalid],
});

export const isIntegrityIndexesReady = () => {
  if (!integrityIndexState.checked) return true;
  return integrityIndexState.verified === true;
};

export const resetIntegrityIndexStatus = () => {
  integrityIndexState = {
    checked: false,
    verified: true,
    missingOrInvalid: [],
    checkedAt: null,
    lastError: null,
  };
};

/**
 * Verify all required financial uniqueness indexes on an active MongoDB connection.
 * Fails closed (marks integrity verified = false) when any required index is missing or non-unique.
 *
 * @param {Object} [params]
 * @param {mongoose.Mongoose|mongoose.Connection} [params.conn=mongoose]
 * @param {Array} [params.specs=REQUIRED_INTEGRITY_INDEXES]
 * @returns {Promise<Object>}
 */
export const verifyRequiredIntegrityIndexes = async ({
  conn = mongoose,
  specs = REQUIRED_INTEGRITY_INDEXES,
} = {}) => {
  const activeConn = conn?.connection || conn;
  const nativeDb = activeConn?.db;

  if (!nativeDb || typeof nativeDb.collection !== 'function') {
    return getIntegrityIndexStatus();
  }

  const missingOrInvalid = [];
  const indexesByCollection = new Map();

  for (const spec of specs) {
    let existing = indexesByCollection.get(spec.collection);
    if (existing === undefined) {
      try {
        existing = await nativeDb.collection(spec.collection).indexes();
      } catch (err) {
        if (err?.code === 26 || err?.codeName === 'NamespaceNotFound') {
          existing = [];
        } else {
          missingOrInvalid.push({
            collection: spec.collection,
            label: spec.label,
            reason: `INDEX_INSPECTION_ERROR: ${err.message}`,
          });
          indexesByCollection.set(spec.collection, null);
          continue;
        }
      }
      indexesByCollection.set(spec.collection, existing);
    }

    if (existing === null) continue;

    const matched = existing.find((idx) => keysMatch(idx.key, spec.key));
    if (!matched) {
      missingOrInvalid.push({
        collection: spec.collection,
        label: spec.label,
        reason: 'MISSING_INDEX',
      });
      continue;
    }

    if (spec.unique && matched.unique !== true) {
      missingOrInvalid.push({
        collection: spec.collection,
        label: spec.label,
        indexName: matched.name,
        reason: 'INDEX_NOT_UNIQUE',
      });
      continue;
    }

    if (spec.requirePartial && !matched.partialFilterExpression) {
      missingOrInvalid.push({
        collection: spec.collection,
        label: spec.label,
        indexName: matched.name,
        reason: 'MISSING_PARTIAL_FILTER_EXPRESSION',
      });
      continue;
    }

    if (spec.requireSparseOrPartial && !matched.sparse && !matched.partialFilterExpression) {
      missingOrInvalid.push({
        collection: spec.collection,
        label: spec.label,
        indexName: matched.name,
        reason: 'MISSING_SPARSE_OR_PARTIAL_OPTION',
      });
    }
  }

  integrityIndexState = {
    checked: true,
    verified: missingOrInvalid.length === 0,
    missingOrInvalid,
    checkedAt: new Date(),
    lastError: missingOrInvalid.length > 0 ? 'REQUIRED_INTEGRITY_INDEXES_MISSING' : null,
  };

  if (!integrityIndexState.verified) {
    console.error(
      `[SECURITY ERROR] Missing or non-unique integrity indexes detected (${missingOrInvalid.length}): ${missingOrInvalid
        .map((m) => `${m.label}[${m.reason}]`)
        .join(', ')}. Financial mutations will fail closed until fixed.`
    );
  }

  return getIntegrityIndexStatus();
};

/**
 * Derives durability and driver options.
 *
 * @param {string} [env=process.env.NODE_ENV]
 * @param {Object} [customConfig={}]
 * @returns {Object}
 */
export const getDurabilityOptions = (
  env = process.env.NODE_ENV,
  customConfig = {}
) => {
  const isProd = env === 'production';

  const customW =
    customConfig.w !== undefined
      ? customConfig.w
      : process.env.MONGO_WRITE_CONCERN;

  const customJ =
    customConfig.journal !== undefined
      ? customConfig.journal
      : process.env.MONGO_JOURNAL;

  const customTimeout =
    customConfig.wtimeoutMS !== undefined
      ? customConfig.wtimeoutMS
      : process.env.MONGO_WTIMEOUT_MS;

  const parsedTimeout = Number(customTimeout);

  return {
    w:
      customW !== undefined
        ? Number.isNaN(Number(customW))
          ? customW
          : Number(customW)
        : isProd
          ? 'majority'
          : 1,

    journal:
      customJ !== undefined
        ? typeof customJ === 'boolean'
          ? customJ
          : customJ === 'true'
        : true,

    wtimeoutMS:
      Number.isFinite(parsedTimeout) && parsedTimeout > 0
        ? parsedTimeout
        : 10000,

    retryWrites: true,
  };
};

/**
 * Validates active database topology and durability policy.
 *
 * Production allows only replica-set or sharded topologies.
 *
 * @param {mongoose.Mongoose|string} connOrEnv
 * @param {Object|string} [topologyOrOptions={}]
 * @param {Object} [optionsMaybe={}]
 * @returns {{isCompliant: boolean, topology: string, effectivePolicy: Object}}
 */
export const validateDurabilityPolicy = (
  connOrEnv,
  topologyOrOptions = {},
  optionsMaybe = {}
) => {
  let env = process.env.NODE_ENV;
  let topology = 'unknown';
  let options = {};
  let conn = null;

  if (typeof connOrEnv === 'string') {
    env = connOrEnv;

    topology =
      typeof topologyOrOptions === 'string'
        ? topologyOrOptions
        : 'unknown';

    options = optionsMaybe || {};
  } else if (connOrEnv && typeof connOrEnv === 'object') {
    conn = connOrEnv;

    topology =
      conn.connection?.client?.topology?.description?.type || 'Unknown';

    options = topologyOrOptions || {};
  }

  const isProd = env === 'production';

  // Enforce acknowledged majority writes and explicit journaling.
  if (isProd) {
    if (
      options.w !== 'majority' ||
      options.journal !== true
    ) {
      throw new Error(
        'FATAL DURABILITY POLICY VIOLATION: Production deployment requires acknowledged majority writes and on-disk journaling.'
      );
    }
  } else if (options.w === 0 || options.w === '0') {
    throw new Error(
      '[DurabilityPolicy] Unacknowledged writes (w: 0) are strictly forbidden in financial ledger environments'
    );
  }

  // Fail closed when production topology is unknown or unsupported.
  const normalizedTopology = String(topology).toLowerCase();

  const isSupportedProductionTopology = [
    'replicaset',
    'replicasetwithprimary',
    'replicasetnoprimary',
    'sharded',
  ].includes(normalizedTopology);

  if (isProd && !isSupportedProductionTopology) {
    throw new Error(
      'FATAL TOPOLOGY POLICY VIOLATION: Production deployment requires a replica-set or sharded cluster topology.'
    );
  }

  if (conn) {
    const host = conn.connection?.host || 'unknown-host';
    const dbName = conn.connection?.name || 'unknown-db';

    console.log(
      `[MongoDB] Connected successfully: ${host} | Database: "${dbName}" | Topology: ${topology} | WriteConcern: ${options.w} | Journal: ${options.journal}`
    );
  }

  return {
    isCompliant: true,
    topology,
    effectivePolicy: options,
  };
};

/**
 * Connect to MongoDB with connection reuse and durability validation.
 *
 * Mongoose readyState:
 * 0 = disconnected
 * 1 = connected
 * 2 = connecting
 * 3 = disconnecting
 *
 * @returns {Promise<mongoose.Mongoose>}
 */
export const connectDB = async () => {
  const uri =
    process.env.MONGODB_URI || 'mongodb://localhost:27017/treadexmine';

  const options = getDurabilityOptions();

  // Reuse an already established connection.
  if (mongoose.connection.readyState === 1) {
    try {
      validateDurabilityPolicy(mongoose, options);
      return mongoose;
    } catch (error) {
      console.error(`[MongoDB] Connection error: ${error.message}`);
      throw error;
    }
  }

  // Reuse an existing in-flight connection attempt.
  if (connectionPromise) {
    return connectionPromise;
  }

  let pendingConnection;

  if (mongoose.connection.readyState === 2) {
    // Wait for a connection initiated outside this module.
    pendingConnection = Promise.resolve()
      .then(() => mongoose.connection.asPromise())
      .then(() => {
        validateDurabilityPolicy(mongoose, options);
        return mongoose;
      });
  } else if (mongoose.connection.readyState === 3) {
    throw new Error(
      '[MongoDB] Connection is currently disconnecting. Retry after disconnection completes.'
    );
  } else {
    // In production, disable implicit Mongoose autoIndex so conflicting Atlas indexes
    // never crash server startup; verifyRequiredIntegrityIndexes() enforces readiness fail-closed.
    const isProd = process.env.NODE_ENV === 'production';
    const connectOptions = isProd
      ? { ...options, autoIndex: process.env.MONGO_AUTO_INDEX === 'true' }
      : options;

    // Defer connect invocation so synchronous errors are also caught.
    pendingConnection = Promise.resolve()
      .then(() => mongoose.connect(uri, connectOptions))
      .then((conn) => {
        validateDurabilityPolicy(conn, options);
        return conn;
      });
  }

  // Cache the pending operation to prevent concurrent connections.
  const currentPromise = pendingConnection
    .catch((error) => {
      console.error(`[MongoDB] Connection error: ${error.message}`);
      throw error;
    })
    .finally(() => {
      // Only clear the promise belonging to this attempt.
      if (connectionPromise === currentPromise) {
        connectionPromise = null;
      }
    });

  connectionPromise = currentPromise;

  return currentPromise;
};

/**
 * Monitor MongoDB connection events.
 */
mongoose.connection.on('disconnected', () => {
  console.warn('[MongoDB] Database connection disconnected');
});

mongoose.connection.on('error', (err) => {
  console.error(`[MongoDB] Database error: ${err.message}`);
});

export default connectDB;
