
import mongoose from 'mongoose';

/**
 * Tracks only an in-flight connection attempt.
 * Resolved and rejected promises are not retained.
 */
let connectionPromise = null;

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
    // Defer connect invocation so synchronous errors are also caught.
    pendingConnection = Promise.resolve()
      .then(() => mongoose.connect(uri, options))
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
